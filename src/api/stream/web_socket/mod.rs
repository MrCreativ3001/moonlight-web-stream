use std::{pin::pin, time::Duration};

use crate::api::{
    bindings::{
        HostStatusError, PairStatus, StreamStatsClientboundMessage, StreamStatsServerboundMessage,
        WebSocketChannel, WebSocketClientboundMessage, WebSocketServerboundMessage,
        WebSocketStreamResponse,
    },
    stream::{
        PACKET_SIZE, apply_role_restrictions,
        web_socket::delay_controller::{DelayController, DelayState},
    },
};
use actix_web::{Error, HttpRequest, HttpResponse, get, rt::spawn, web::Payload};
use actix_ws::{Message, MessageStream, Session};
use bytes::Bytes;
use moonlight_common::{
    proto::stream::{
        audio::stream::AudioStreamEvent, control::stream::ControlStreamEvent,
        video::stream::VideoStreamEvent,
    },
    tokio::{MoonlightStream, MoonlightStreamEvent},
    types::{
        app::AppId,
        audio::AudioConfig,
        connection::{EncryptionFlags, MoonlightStreamSettings, StreamingConfig},
        control::{
            ActiveGamepads,
            packet::{ControlPacket, ControlPacketConfig, PacketDirection},
        },
        error::Error as MoonlightError,
        video::{ColorRange, ColorSpace, ServerFrameType, VideoCapabilities, VideoFormats},
    },
};
use tokio::{
    select,
    sync::mpsc::{UnboundedSender, unbounded_channel},
    time::{Instant, interval, sleep},
};
use tracing::{Instrument, debug, debug_span, error, info, instrument, trace, warn};

use crate::{
    api::stream::create_control_packet_config,
    app::{AppError, host::HostId, user::AuthenticatedUser},
};

/// Queue delay below which the client has caught up and video is sent again.
const RESUME_DELAY: Duration = Duration::from_millis(50);
/// Minimum time between idr requests while video is dropped.
const IDR_REQUEST_INTERVAL: Duration = Duration::from_millis(250);
/// If the delay is still high after dropping video for this long, nothing is queued anymore
/// and the latency of the link itself has changed.
// ponytail: fixed timeout, a slow link with a large send buffer can take longer to drain
const REBASE_AFTER: Duration = Duration::from_millis(500);
/// After resuming, the idr itself briefly raises the delay, so only severe delay drops video again.
const RESUME_GRACE: Duration = Duration::from_millis(300);

mod delay_controller;

enum WsData {
    Ping(Bytes),
    Bytes(Bytes),
    Video(Bytes),
    Text(String),
}

#[get("/host/stream/web_socket")]
#[instrument(skip(user, req, body_stream), fields(user = %user.id()))]
pub async fn web_socket_stream(
    mut user: AuthenticatedUser,
    req: HttpRequest,
    body_stream: Payload,
) -> Result<HttpResponse, Error> {
    if !user
        .role()
        .await?
        .permissions()
        .await?
        .allow_transport_websockets
    {
        return Err(AppError::Forbidden.into());
    }

    // upgrade connection to web socket connection
    let (res, ws_sender, ws_receiver) = actix_ws::handle(&req, body_stream)?;

    spawn(
        async move {
            match handle_ws(user, ws_sender, ws_receiver).await {
                Ok(_) => {}
                Err(err) => {
                    error!(error = %err, "stream failed");
                }
            }
        }
        .instrument(debug_span!("ws handler")),
    );

    Ok(res)
}

async fn handle_ws(
    mut user: AuthenticatedUser,
    mut ws_sender: Session,
    mut ws_receiver: MessageStream,
) -> Result<(), AppError> {
    let control_config = create_control_packet_config();

    let (stream, app_title) = match start_ws_stream(&mut user, &mut ws_receiver).await {
        Ok(value) => value,
        Err(err) => {
            if let Some(message) = ws_error_message(&err) {
                if let Ok(text) = serde_json::to_string(&message) {
                    let _ = ws_sender.text(text).await;
                }
                let _ = ws_sender.close(None).await;
            }
            return Err(err);
        }
    };

    // send stream start response
    let audio_setup = stream.audio_setup();
    let video_setup = stream.video_setup();

    let response = WebSocketClientboundMessage::Response(WebSocketStreamResponse {
        video_codec: video_setup.format as u32,
        audio_sample_rate: audio_setup.sample_rate,
        audio_channel_count: audio_setup.channel_count,
        audio_streams: audio_setup.streams,
        audio_coupled_streams: audio_setup.coupled_streams,
        audio_samples_per_frame: audio_setup.samples_per_frame,
        audio_mapping: audio_setup.mapping,
        app_name: app_title,
    });
    info!(response = ?response, "sending response to client");

    let (mut ws_channel_sender, mut ws_channel_receiver) = unbounded_channel();
    spawn(
        async move {
            while let Some(data) = ws_channel_receiver.recv().await {
                match data {
                    WsData::Bytes(bytes) | WsData::Video(bytes) => {
                        if ws_sender.binary(bytes).await.is_err() {
                            break;
                        }
                    }
                    WsData::Text(text) => {
                        if ws_sender.text(text).await.is_err() {
                            break;
                        }
                    }
                    WsData::Ping(bytes) => {
                        if ws_sender.ping(&bytes).await.is_err() {
                            break;
                        }
                    }
                }
            }

            debug!("stopped web socket sending task");
        }
        .instrument(debug_span!("ws_sender")),
    );

    // send response
    if !send_ws_message(&mut ws_channel_sender, response) {
        error!("failed to send web socket stream response");
        return Err(AppError::StreamClosed);
    }

    // main loop
    if let Err(err) = ws_loop(ws_channel_sender, ws_receiver, stream, control_config).await {
        error!(error = %err, "web socket main loop errored, closing stream");
    }

    Ok(())
}

async fn ws_loop(
    mut ws_sender: UnboundedSender<WsData>,
    mut ws_receiver: MessageStream,
    mut stream: MoonlightStream,
    control_config: ControlPacketConfig,
) -> Result<(), AppError> {
    let mut relay_stats_ticker = pin!(interval(Duration::from_secs(1)));

    let mut ping_ticker = pin!(interval(Duration::from_millis(100)));
    let mut delay_controller = DelayController::default();

    let mut dropping_video = false; // dropping by default to get rtt
    let mut dropping_video_since: Option<Instant> = None;
    let mut last_idr_request = Instant::now();
    let mut resumed_at = Instant::now();
    let mut ws_stopped = false;

    loop {
        if !stream.is_alive() {
            break;
        }

        delay_controller.update(Instant::now());

        select! {
            // drive the moonlight stream forward
            result = stream.drive() => {
                let event = result?;

                match event {
                    MoonlightStreamEvent::Audio(AudioStreamEvent::OnFrame(frame)) => {
                        if ws_stopped {
                            continue;
                        }

                        let mut buffer = vec![0; 1 + frame.buffer.len()];
                        buffer[1..].copy_from_slice(&frame.buffer);

                        buffer[0] = WebSocketChannel::AUDIO;

                        if matches!(delay_controller.delay_state(Instant::now()), DelayState::Severe) {
                            trace!("dropping audio packet because of congestion");
                            continue;
                        }

                        if ws_sender.send(WsData::Bytes(buffer.into())).is_err() {
                            warn!("failed to relay audio packet");
                        }
                    }
                    MoonlightStreamEvent::Video(VideoStreamEvent::SignalIdr) => {
                        if let Err(err)=  stream.send_raw(ControlPacket::RequestIdr) {
                            warn!(error = %err, "failed to request idr after the moonlight video stream requested an idr");
                        }
                    }
                    MoonlightStreamEvent::Video(VideoStreamEvent::OnFrame(frame)) => {
                        if ws_stopped {
                            continue;
                        }

                        // TODO: make frame type from video packet public, 2==Idr
                        let is_idr = frame.metadata.frame_type == ServerFrameType::Idr;

                        let now = Instant::now();

                        if let Some(since) = dropping_video_since {
                            // A stalled client is behind, not on a slower link, so only answered pings may move the base.
                            if now.duration_since(since) >= REBASE_AFTER
                                && delay_controller.queue_delay(now) > RESUME_DELAY
                                && !delay_controller.is_stalled(now)
                            {
                                debug!(queue_delay = ?delay_controller.queue_delay(now), "delay stays high without video, taking it as the new base latency");
                                delay_controller.rebase();
                            }

                            let caught_up = delay_controller.queue_delay(now) <= RESUME_DELAY;

                            if is_idr && caught_up {
                                info!(dropped_for = ?now.duration_since(since), "web socket client caught up, resuming video");

                                dropping_video_since = None;
                                resumed_at = now;
                                dropping_video = false;
                            } else {
                                // Only request an idr once the queue has drained, an earlier one would be dropped too.
                                if caught_up && now.duration_since(last_idr_request) >= IDR_REQUEST_INTERVAL {
                                    last_idr_request = now;

                                    if let Err(err) = stream.send_raw(ControlPacket::RequestIdr) {
                                        warn!(error = %err, "failed to request idr");
                                    }
                                }
                                continue;
                            }
                        } else if match delay_controller.delay_state(now) {
                            DelayState::Normal => false,
                            DelayState::Congested => now.duration_since(resumed_at) >= RESUME_GRACE,
                            DelayState::Severe => true,
                        } {
                            warn!(queue_delay = ?delay_controller.queue_delay(now), "web socket client is behind, dropping video until it caught up");

                            dropping_video_since = Some(now);
                            dropping_video = true;
                            continue;
                        }

                        if dropping_video {
                            continue;
                        }

                        // Copy frame into buffer
                        let frame_data_len = frame.buffers.iter().fold(0, |i, frame| i + frame.data.len());
                        let mut packet_buffer = vec![0; 1 + 5 + frame_data_len];

                        {
                            let mut pos = 1 + 5;
                            for buffer in frame.buffers {
                                let new_pos = pos + buffer.data.len();
                                packet_buffer[pos..new_pos].copy_from_slice(&buffer.data);

                                pos = new_pos;
                            }
                        }

                        // TODO: avoid using payloading and depayloading the frame like this
                        // Set other metadata of this packet
                        packet_buffer[0] = WebSocketChannel::VIDEO;
                        packet_buffer[1] = if is_idr {
                            1
                        } else {
                            0
                        };
                        packet_buffer[2..6].copy_from_slice(
                            &(frame.metadata.timestamp.as_micros() as u32).to_be_bytes(),
                        );

                        if ws_sender.send(WsData::Video(packet_buffer.into())).is_err() {
                            warn!("failed to relay video packet");
                        }
                    }
                    MoonlightStreamEvent::Control(ControlStreamEvent::Packet(packet)) => {
                        let mut buffer = vec![0; ControlPacket::MAX_SIZE + 1];

                        buffer[0] = WebSocketChannel::CONTROL;

                        #[allow(clippy::unwrap_used)]
                        let packet_len = packet
                            .serialize(&control_config, buffer[1..].as_mut_array().unwrap())
                            .unwrap();

                        buffer.truncate(1 + packet_len);

                        if ws_sender.send(WsData::Bytes(buffer.into())).is_err() {
                            warn!(packet = ?packet, "failed to relay control packet");
                        }
                    }
                    _ => {}
                }
            }
            // delay controller
            _ = ping_ticker.tick() => {
                let bytes = delay_controller.on_ping_send(Instant::now());

                if ws_sender.send(WsData::Ping(bytes)).is_err() {
                    warn!("failed to send ping");
                }
            }
            // relay stats
            _ = relay_stats_ticker.tick() => {
                let rtt = match stream.estimated_rtt() {
                    Ok(value) => value,
                    Err(err) => {
                        warn!(error = %err, "failed to send rtt to client");
                        break;
                    }
                };

                send_ws_message(
                    &mut ws_sender,
                    WebSocketClientboundMessage::Stats(StreamStatsClientboundMessage::RelayRtt {
                        rtt_ms: rtt.rtt.as_millis() as u32,
                        rtt_variance_ms: rtt.rtt_variance.as_millis() as u32,
                    })
                );
            }
            // Handle incoming ws requests
            result = ws_receiver.recv(), if !ws_stopped => {
                let Some(Ok(message)) = result else {
                    ws_stopped = true;
                    let _ = stream.disconnect();
                    continue;
                };

                match message {
                    Message::Binary(message) => {
                        if message.is_empty() {
                            continue;
                        }

                        if message[0] == WebSocketChannel::CONTROL {
                            let Some(packet) = ControlPacket::deserialize(
                                PacketDirection::ServerBound,
                                &control_config,
                                &message[1..],
                            ) else {
                                warn!(message = ?message, "received unknown control packet");
                                continue;
                            };

                            if let Err(err) = stream.send_raw(packet) {
                                warn!(error = %err, "failed to send control packet");
                            }
                        }
                    }
                    Message::Text(text) => {
                        let message = match serde_json::from_str::<WebSocketServerboundMessage>(&text) {
                            Ok(value) => value,
                            Err(err) => {
                                warn!(error = %err, "failed to deserialize serverbound web socket message");
                                continue;
                            }
                        };

                        if let WebSocketServerboundMessage::Stats(StreamStatsServerboundMessage::Ping(id)) =
                            message
                        {
                            send_ws_message(&mut ws_sender, WebSocketClientboundMessage::Stats(StreamStatsClientboundMessage::Pong(id)));
                        }
                    }
                    Message::Pong(bytes) => {
                        delay_controller.on_pong_receive(&bytes, Instant::now());
                    }
                    Message::Close(_) => {
                        // The client closed the web socket. Stop the host stream,
                        // but keep driving it so the host gets a graceful
                        // disconnect, and stop relaying video and audio to the
                        // closed connection.
                        info!("client closed the web socket, stopping the host stream");
                        ws_stopped = true;
                        let _ = stream.disconnect();
                    }
                    _ => {}
                }
            }
        }
    }

    Ok(())
}

fn send_ws_message(
    sender: &mut UnboundedSender<WsData>,
    message: WebSocketClientboundMessage,
) -> bool {
    trace!(message = ?message, "sending text message to client");

    let text = match serde_json::to_string(&message) {
        Ok(value) => value,
        Err(err) => {
            warn!(error = %err, "failed to send web socket message");
            return false;
        }
    };

    if let Err(err) = sender.send(WsData::Text(text)) {
        warn!(error = %err, "failed to send web socket message");
        return false;
    }

    true
}

fn resolve_supported_video_formats(supported_codecs: u32, preferred_codecs: u32) -> VideoFormats {
    let supported = VideoFormats::from_bits_retain(supported_codecs);
    let preferred = VideoFormats::from_bits_retain(preferred_codecs);

    if preferred.is_empty() {
        supported
    } else {
        supported & preferred
    }
}

async fn start_ws_stream(
    user: &mut AuthenticatedUser,
    ws_receiver: &mut MessageStream,
) -> Result<(MoonlightStream, Option<String>), AppError> {
    // See if the user is allowed to use web sockets
    let permissions = user.role().await?.permissions().await?;
    if !permissions.allow_transport_websockets {
        return Err(AppError::Forbidden);
    }

    // Wait for stream request
    let stream_request = select! {
        _ = sleep(Duration::from_secs(10)) => {
            return Err(AppError::StreamClosed);
        }
        request = ws_receiver.recv() => request
    };

    // Deserialize message
    let stream_request = match stream_request.expect("stream request") {
        Ok(Message::Text(text)) => text,
        Ok(message) => {
            error!(message = ?message, "web socket received unexpected start message");
            return Err(AppError::StreamClosed);
        }
        Err(err) => {
            error!(error = %err, "web socket protocol error");
            return Err(AppError::StreamClosed);
        }
    };
    let stream_request = match serde_json::from_str::<WebSocketServerboundMessage>(&stream_request)
    {
        Ok(WebSocketServerboundMessage::Request(request)) => request,
        Ok(message) => {
            error!(message = ?message, "expected web socket stream request but got another message");
            return Err(AppError::StreamClosed);
        }
        Err(err) => {
            error!(error = %err, "failed to deserialize json");
            return Err(AppError::StreamClosed);
        }
    };

    // -- Get host
    let host_id = HostId(stream_request.host_id);
    let mut host = user.host(host_id).await?;

    let mut client = host.use_moonlight_client(user).await?;

    let pair_status = host.is_paired(user).await?;
    if !matches!(pair_status, PairStatus::Paired) {
        return Err(AppError::HostNotPaired);
    }

    // -- Get Apps
    let app_id = AppId(stream_request.app_id);
    let apps = client.app_list().await?;
    let app_title = apps
        .into_iter()
        .find(|app| app.id == app_id)
        .map(|app| app.title);

    // -- Start stream
    // get settings
    let mut settings = MoonlightStreamSettings {
        width: stream_request.width,
        height: stream_request.height,
        fps: stream_request.fps,
        fps_x100: stream_request.fps * 100,
        bitrate: stream_request.bitrate,
        packet_size: PACKET_SIZE,
        encryption_flags: EncryptionFlags::AUDIO | EncryptionFlags::FOUNDATION_MICROPHONE,
        streaming_remotely: StreamingConfig::Auto,
        sops: true,
        hdr: stream_request.hdr,
        supported_video_formats: resolve_supported_video_formats(
            stream_request.supported_codecs,
            stream_request.preferred_codecs,
        ),
        // TODO: color range?
        color_space: ColorSpace::Rec709,
        color_range: ColorRange::Limited,
        local_audio_play_mode: stream_request.local_audio_play_mode,
        audio_config: AudioConfig::STEREO,
        gamepads_attached: ActiveGamepads::empty(),
        gamepads_persist_after_disconnect: false,
        // TODO: mic?
        enable_mic: false,
    };

    // apply permissions
    apply_role_restrictions(&permissions, &mut settings);

    if settings.supported_video_formats.is_empty() {
        error!(
            supported_codecs = stream_request.supported_codecs,
            preferred_codecs = stream_request.preferred_codecs,
            "failed to start stream because no compatible video codec is available"
        );
        return Err(AppError::WebRtcClientCodecNotSupported);
    }

    // adjust settings
    let info = client.server_info().await?;

    settings.adjust_for_server(
        info.app_version,
        &info.gfe_version,
        info.server_codec_mode_support,
    )?;

    info!(settings = ?settings, "starting stream");

    // start stream
    let stream = client
        .start_stream(settings, VideoCapabilities::default(), app_id)
        .await?;

    info!("connected to host");

    Ok((stream, app_title))
}

fn ws_error_message(err: &AppError) -> Option<WebSocketClientboundMessage> {
    let AppError::Moonlight(MoonlightError::StatusCode { code, reason }) = err else {
        return None;
    };

    let status = HostStatusError {
        code: *code,
        reason: reason.clone(),
    };
    Some(WebSocketClientboundMessage::HostStatusError(status))
}

#[cfg(test)]
mod tests {
    use moonlight_common::types::error::Error as MoonlightError;

    use crate::{
        api::bindings::{HostStatusError, WebSocketClientboundMessage},
        app::AppError,
    };

    use super::*;

    #[test]
    fn preferred_codecs_zero_uses_all_supported_codecs() {
        let supported = (VideoFormats::H264 | VideoFormats::H265 | VideoFormats::AV1_MAIN8).bits();

        assert_eq!(
            resolve_supported_video_formats(supported, 0),
            VideoFormats::H264 | VideoFormats::H265 | VideoFormats::AV1_MAIN8
        );
    }

    #[test]
    fn preferred_codecs_filters_supported_codecs() {
        let supported = 63233;
        let preferred = (VideoFormats::H264 | VideoFormats::H264_HIGH8_444).bits();

        let resolved = resolve_supported_video_formats(supported, preferred);
        assert_eq!(resolved, VideoFormats::H264);
        assert!(!resolved.contains(VideoFormats::AV1_MAIN8));
        assert!(!resolved.contains(VideoFormats::H265));
    }

    #[test]
    fn preferred_codecs_does_not_enable_unsupported_codecs() {
        let supported = VideoFormats::H264.bits();
        let preferred = (VideoFormats::H264 | VideoFormats::AV1_MAIN8).bits();

        assert_eq!(
            resolve_supported_video_formats(supported, preferred),
            VideoFormats::H264
        );
    }

    #[test]
    fn preferred_codecs_disjoint_from_supported_returns_empty() {
        let supported = VideoFormats::H264.bits();
        let preferred = VideoFormats::AV1_MAIN8.bits();

        assert!(resolve_supported_video_formats(supported, preferred).is_empty());
    }

    #[test]
    fn ws_error_message_serializes_moonlight_status_code() {
        let err = AppError::Moonlight(MoonlightError::StatusCode {
            code: 410,
            reason: "App terminated.".to_string(),
        });

        let message = ws_error_message(&err).expect("status error message");
        match &message {
            WebSocketClientboundMessage::HostStatusError(status) => {
                assert_eq!(
                    status,
                    &HostStatusError {
                        code: 410,
                        reason: "App terminated.".to_string(),
                    }
                );
            }
            other => panic!("unexpected ws message variant: {other:?}"),
        }

        let json: serde_json::Value =
            serde_json::to_value(&message).expect("serialize HostStatusError");
        assert_eq!(
            json,
            serde_json::json!({
                "HostStatusError": {
                    "code": 410,
                    "reason": "App terminated."
                }
            })
        );
    }

    #[test]
    fn ws_error_message_ignores_non_status_errors() {
        let err = AppError::Moonlight(MoonlightError::ConnectionFailed);
        assert!(ws_error_message(&err).is_none());
        assert!(ws_error_message(&AppError::HostNotPaired).is_none());
    }
}

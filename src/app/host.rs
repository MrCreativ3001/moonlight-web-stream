use std::fmt::{Debug, Formatter};

use crate::api::bindings::{self, DetailedHost, HostOwner, HostState, PairStatus, UndetailedHost};
use actix_web::web::Bytes;
use moonlight_common::{
    crypto::{Certificate, PrivateKey, rustcrypto},
    tokio::{MoonlightClient, magic_packet::broadcast_magic_packet},
    types::{
        error::Error as MoonlightError,
        http::{pair::PairPin, server_info::ServerInfoResponse},
    },
};
use pem::Pem;

use crate::app::{
    AppError, AppInner, AppRef,
    storage::{StorageHost, StorageHostModify, StorageHostPairInfo},
    user::{AuthenticatedUser, RoleType, UserId},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct HostId(pub u32);

pub struct Host {
    pub(super) app: AppRef,
    pub(super) id: HostId,
    pub(super) cache_storage: Option<StorageHost>,
    pub(super) cache_host_info: Option<(UserId, ServerInfoResponse)>,
}

impl Debug for Host {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}", self.id)
    }
}

// TODO: replace this by the moonlight common rust app id
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AppId(pub u32);

impl From<AppId> for moonlight_common::types::app::AppId {
    fn from(value: AppId) -> Self {
        Self(value.0)
    }
}

pub struct App {
    pub id: AppId,
    pub title: String,
    pub is_hdr_supported: bool,
}

impl From<moonlight_common::types::app::App> for App {
    fn from(value: moonlight_common::types::app::App) -> Self {
        Self {
            id: AppId(value.id.0),
            title: value.title,
            is_hdr_supported: value.is_hdr_supported,
        }
    }
}
impl From<App> for bindings::App {
    fn from(value: App) -> Self {
        Self {
            app_id: value.id.0,
            title: value.title,
            is_hdr_supported: value.is_hdr_supported,
        }
    }
}

impl Host {
    #[allow(dead_code)]
    pub fn id(&self) -> HostId {
        self.id
    }

    async fn can_use(&self, user: &mut AuthenticatedUser) -> Result<(), AppError> {
        let owner = self.owner().await?;
        if owner.is_none()
            || owner == Some(user.id())
            || matches!(user.role().await?.ty().await?, RoleType::Admin)
        {
            Ok(())
        } else {
            Err(AppError::Forbidden)
        }
    }

    pub async fn modify(
        &mut self,
        user: &mut AuthenticatedUser,
        modify: StorageHostModify,
    ) -> Result<(), AppError> {
        self.can_use(user).await?;

        let app = self.app.access()?;

        self.cache_storage = None;

        app.storage.modify_host(self.id, modify).await?;

        Ok(())
    }

    pub async fn owner(&self) -> Result<Option<UserId>, AppError> {
        let app = self.app.access()?;

        let host = self.storage_host(&app).await?;

        Ok(host.owner)
    }
    async fn owner_info(
        &self,
        user: &AuthenticatedUser,
        this: &StorageHost,
    ) -> Result<HostOwner, AppError> {
        Ok(match this.owner {
            None => HostOwner::Global,
            Some(user_id) if user.id() == user_id => HostOwner::ThisUser,
            _ => unreachable!(),
        })
    }

    pub async fn undetailed_host_cached(
        &self,
        user: &mut AuthenticatedUser,
    ) -> Result<UndetailedHost, AppError> {
        self.can_use(user).await?;

        let app = self.app.access()?;

        let storage = self.storage_host(&app).await?;
        let owner = self.owner_info(user, &storage).await?;

        Ok(UndetailedHost {
            host_id: storage.id.0,
            name: storage.cache.name,
            owner,
            paired: if storage.pair_info.is_some() {
                PairStatus::Paired
            } else {
                PairStatus::NotPaired
            },
            server_state: None,
        })
    }

    pub async fn use_moonlight_client(
        &mut self,
        user: &mut AuthenticatedUser,
    ) -> Result<MoonlightClient, AppError> {
        let app = self.app.access()?;

        let user_unique_id = user.host_unique_id().await?;
        let host_data = self.storage_host(&app).await?;

        let mut client = MoonlightClient::new(
            host_data.address.clone(),
            host_data.http_port,
            Some(user_unique_id),
            &rustcrypto::CRYPTO_PROVIDER,
        )?;

        if let Some(pair_info) = host_data.pair_info {
            client.set_identity(
                Certificate {
                    der: Bytes::copy_from_slice(pair_info.client_certificate.contents()),
                },
                PrivateKey {
                    der: Bytes::copy_from_slice(pair_info.client_private_key.contents()),
                },
                Certificate {
                    der: Bytes::copy_from_slice(pair_info.server_certificate.contents()),
                },
            )?;
        }

        Ok(client)
    }

    async fn storage_host(&self, app: &AppInner) -> Result<StorageHost, AppError> {
        if let Some(host) = self.cache_storage.as_ref() {
            return Ok(host.clone());
        }

        app.storage.get_host(self.id).await
    }

    fn is_offline<T>(&self, result: Result<T, MoonlightError>) -> Result<Option<T>, AppError> {
        match result {
            Ok(value) => Ok(Some(value)),
            Err(MoonlightError::ConnectionFailed | MoonlightError::ConnectionTimeout) => Ok(None),
            Err(err) => Err(err.into()),
        }
    }
    // None = Offline
    async fn host_info(
        &mut self,
        _app: &AppInner,
        user: &mut AuthenticatedUser,
    ) -> Result<Option<ServerInfoResponse>, AppError> {
        let user_id = user.id();

        if let Some((cache_user_id, cache)) = self.cache_host_info.as_ref()
            && *cache_user_id == user_id
        {
            return Ok(Some(cache.clone()));
        }

        let mut client = self.use_moonlight_client(user).await?;

        let info = match self.is_offline(client.server_info().await) {
            Ok(Some(value)) => value,
            err => return err,
        };

        self.cache_host_info = Some((user_id, info.clone()));

        Ok(Some(info))
    }

    pub async fn undetailed_host(
        &mut self,
        user: &mut AuthenticatedUser,
    ) -> Result<UndetailedHost, AppError> {
        self.can_use(user).await?;

        let app = self.app.access()?;

        let storage = self.storage_host(&app).await?;
        let owner = self.owner_info(user, &storage).await?;

        match self.host_info(&app, user).await {
            Ok(Some(info)) => Ok(UndetailedHost {
                host_id: self.id.0,
                name: info.host_name,
                owner,
                paired: PairStatus::from_paired(info.paired),
                server_state: Some(HostState::from(info.state)),
            }),
            Ok(None) => {
                let host = self.storage_host(&app).await?;

                let paired = if host.pair_info.is_some() {
                    PairStatus::Paired
                } else {
                    PairStatus::NotPaired
                };

                Ok(UndetailedHost {
                    host_id: self.id.0,
                    name: host.cache.name,
                    owner,
                    paired,
                    server_state: None,
                })
            }
            Err(err) => Err(err),
        }
    }
    pub async fn detailed_host(
        &mut self,
        user: &mut AuthenticatedUser,
    ) -> Result<DetailedHost, AppError> {
        self.can_use(user).await?;

        let app = self.app.access()?;

        let storage = self.storage_host(&app).await?;

        let owner = self.owner_info(user, &storage).await?;

        match self.host_info(&app, user).await {
            Ok(Some(info)) => Ok(DetailedHost {
                host_id: self.id.0,
                owner,
                name: info.host_name,
                paired: PairStatus::from_paired(info.paired),
                server_state: Some(HostState::from(info.state)),
                address: storage.address,
                http_port: storage.http_port,
                https_port: info.https_port,
                external_port: info.external_port,
                version: info.app_version.to_string(),
                gfe_version: info.gfe_version,
                unique_id: info.unique_id.to_string(),
                mac: info.mac.map(|mac| mac.to_string()),
                local_ip: info.local_ip.to_string(),
                current_game: info.current_game,
                max_luma_pixels_hevc: info.max_luma_pixels_hevc,
                server_codec_mode_support: info.server_codec_mode_support.bits(),
            }),
            Ok(None) => {
                let paired = if storage.pair_info.is_some() {
                    PairStatus::Paired
                } else {
                    PairStatus::NotPaired
                };

                Ok(DetailedHost {
                    host_id: self.id.0,
                    owner,
                    name: storage.cache.name,
                    paired,
                    server_state: None,
                    address: storage.address,
                    http_port: storage.http_port,
                    https_port: 0,
                    external_port: None,
                    version: "Offline".to_string(),
                    gfe_version: "Offline".to_string(),
                    unique_id: "Offline".to_string(),
                    mac: storage.cache.mac.map(|mac| mac.to_string()),
                    local_ip: "Offline".to_string(),
                    current_game: 0,
                    max_luma_pixels_hevc: 0,
                    server_codec_mode_support: 0,
                })
            }
            Err(err) => Err(err),
        }
    }

    pub async fn is_paired(
        &mut self,
        user: &mut AuthenticatedUser,
    ) -> Result<PairStatus, AppError> {
        self.can_use(user).await?;

        let app = self.app.access()?;

        match self.host_info(&app, user).await? {
            Some(info) => Ok(PairStatus::from_paired(info.paired)),
            None => Ok(PairStatus::NotPaired),
        }
    }

    pub async fn pair(
        &mut self,
        user: &mut AuthenticatedUser,
        pin: PairPin,
    ) -> Result<(), AppError> {
        self.can_use(user).await?;

        let user_id = user.id();
        let app = self.app.access()?;

        let info = self
            .host_info(&app, user)
            .await?
            .ok_or(AppError::HostNotFound)?;

        if info.paired {
            return Err(AppError::HostPaired);
        }

        let device_name = app.config.moonlight.pair_device_name.clone();

        let mut client = self.use_moonlight_client(user).await?;

        let (client_certificate, client_private_key) = rustcrypto::CRYPTO_PROVIDER
            .certificate_provider
            .generate_new_client_certificate()?;

        // Store pair info
        client
            .pair(
                client_certificate.clone(),
                client_private_key.clone(),
                device_name,
                pin,
            )
            .await?;
        let info = client.server_info().await?;

        let host_name = info.host_name.clone();
        let mac = info.mac;

        self.cache_host_info = Some((user_id, info.clone()));

        let Some((_, _, server_identifier)) = client.identity() else {
            unreachable!()
        };

        let modify = StorageHostModify {
            pair_info: Some(Some(StorageHostPairInfo {
                client_certificate: Pem::from(client_certificate),
                client_private_key: Pem::from(client_private_key),
                server_certificate: Pem::from(server_identifier),
            })),
            cache_name: Some(host_name),
            cache_mac: Some(mac),
            ..Default::default()
        };

        self.modify(user, modify).await
    }

    pub async fn wake(&self, user: &mut AuthenticatedUser) -> Result<(), AppError> {
        self.can_use(user).await?;

        let app = self.app.access()?;

        let storage = self.storage_host(&app).await?;

        if let Some(mac) = storage.cache.mac {
            broadcast_magic_packet(mac).await?;
            Ok(())
        } else {
            Err(AppError::HostNotFound)
        }
    }

    pub async fn list_apps(&mut self, user: &mut AuthenticatedUser) -> Result<Vec<App>, AppError> {
        self.can_use(user).await?;

        let mut client = self.use_moonlight_client(user).await?;
        let apps = client.app_list().await?;

        let apps = apps.into_iter().map(App::from).collect::<Vec<_>>();

        Ok(apps)
    }
    pub async fn app_image(
        &mut self,
        user: &mut AuthenticatedUser,
        app_id: AppId,
        force_refresh: bool,
    ) -> Result<Bytes, AppError> {
        self.can_use(user).await?;

        let app = self.app.access()?;

        let cache_key = (user.id(), self.id, app_id);
        if !force_refresh {
            {
                let app_images = app.app_image_cache.read().await;
                if let Some(app_image) = app_images.get(&cache_key) {
                    return Ok(app_image.clone());
                }
            }
        }

        let mut client = self.use_moonlight_client(user).await?;
        let app_image = client.request_app_image(app_id.into()).await?;

        {
            let mut app_images = app.app_image_cache.write().await;
            app_images.insert(cache_key, app_image.clone());
        }

        Ok(app_image)
    }

    pub async fn cancel_app(&mut self, user: &mut AuthenticatedUser) -> Result<bool, AppError> {
        self.can_use(user).await?;

        let mut client = self.use_moonlight_client(user).await?;

        let success = client.cancel().await?;

        Ok(success)
    }

    pub async fn delete(self, user: &mut AuthenticatedUser) -> Result<(), AppError> {
        let app = self.app.access()?;

        let host = app.storage.get_host(self.id).await?;

        if host.owner == Some(user.id())
            || matches!(user.role().await?.ty().await?, RoleType::Admin)
        {
            {
                let mut app_images = app.app_image_cache.write().await;
                app_images.retain(|(_, host_id, _), _| *host_id != self.id);
            }

            drop(app);
            self.delete_no_auth().await
        } else {
            Err(AppError::Forbidden)
        }
    }
    pub async fn delete_no_auth(self) -> Result<(), AppError> {
        let app = self.app.access()?;

        app.storage.remove_host(self.id).await?;

        Ok(())
    }
}

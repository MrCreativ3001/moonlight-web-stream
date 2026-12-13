# syntax=docker/dockerfile:1.6
FROM ubuntu:24.04

ENV MOONLIGHT_WEB_PATH=/moonlight-web

ARG GID=999
ARG UID=999

# Create a non-root user
RUN groupadd -g ${GID} -r moonlight && useradd -u ${UID} -r -g moonlight -d ${MOONLIGHT_WEB_PATH} -s /sbin/nologin moonlight

# Create / Go to app directory
WORKDIR ${MOONLIGHT_WEB_PATH}

# Download the release binary, pinned to a release tag and verified by sha256.
# To upgrade: change the tag in the URL and the checksum together.
# Requires BuildKit (Dockerfile frontend 1.6+).
ADD --checksum=sha256:4b6de5c1c35553e9d35bd67a3343ebd01f67d0a4216116c09b78b12adccc03df https://github.com/MrCreativ3001/moonlight-web-stream/releases/download/v3.0.2/moonlight-web-x86_64-unknown-linux-gnu.tar.gz /tmp/app.tar.gz

# Extract it, create server directory, and change ownership
RUN tar -xvzf /tmp/app.tar.gz --strip-components=1 -C ${MOONLIGHT_WEB_PATH}/ && \
    rm /tmp/app.tar.gz && \
    mkdir -p ${MOONLIGHT_WEB_PATH}/server && \
    chown -R moonlight:moonlight ${MOONLIGHT_WEB_PATH} && \
    chmod +x ${MOONLIGHT_WEB_PATH}/web-server

# Create a volume with the config.json and data.json
VOLUME ${MOONLIGHT_WEB_PATH}/server

# Expose the port (adjust if you changed it)
EXPOSE 8080 40000-40100/udp

# TCP-level check only: passes when the HTTP port accepts connections.
# Ubuntu base has no curl, so bash's /dev/tcp is used.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080"]

# Create an entrypoint
COPY entrypoint.sh /entrypoint.sh
RUN chown moonlight:moonlight /entrypoint.sh && \
    chmod +x /entrypoint.sh

# Switch to the non-root user
USER moonlight

# Run the binary
ENTRYPOINT ["/entrypoint.sh"]

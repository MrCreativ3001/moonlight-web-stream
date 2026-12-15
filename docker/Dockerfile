FROM ubuntu:24.04

ENV MOONLIGHT_WEB_PATH=/moonlight-web

ARG GID=999
ARG UID=999

# Create a non-root user
RUN groupadd -g ${GID} -r moonlight && useradd -u ${UID} -r -g moonlight -d ${MOONLIGHT_WEB_PATH} -s /sbin/nologin moonlight

# Create / Go to app directory
WORKDIR ${MOONLIGHT_WEB_PATH}

# Download the release binary
ADD https://github.com/MrCreativ3001/moonlight-web-stream/releases/latest/download/moonlight-web-x86_64-unknown-linux-gnu.tar.gz /tmp/app.tar.gz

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
# The base image has no curl, so bash's /dev/tcp is used.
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

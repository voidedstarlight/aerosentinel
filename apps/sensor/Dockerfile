FROM --platform=$BUILDPLATFORM python:3.12-slim AS wheels
ARG TARGETARCH
COPY apps/sensor/requirements.txt .
# Select Python wheels for the target Pi or server without executing foreign binaries.
RUN case "$TARGETARCH" in amd64) arch=x86_64 ;; arm64) arch=aarch64 ;; *) exit 1 ;; esac && \
    pip install --no-cache-dir --no-compile --only-binary=:all: \
      --platform "manylinux2014_$arch" --platform "manylinux_2_17_$arch" --platform "manylinux_2_31_$arch" --platform "manylinux_2_28_$arch" --platform "manylinux_2_34_$arch" \
      --target /deps -r requirements.txt && mkdir /data

FROM python:3.12-slim AS runtime
WORKDIR /app
COPY --from=wheels /deps/ /usr/local/lib/python3.12/site-packages/
COPY --from=wheels --chown=1000:1000 /data /data
COPY apps/sensor/package.json ./
COPY apps/sensor/src/ ./
EXPOSE 1832
COPY packages/telemetry/host_metrics.py ./
USER 1000:1000
ENV DB_PATH=/data/events.sqlite3 PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-m", "uvicorn", "sensor:app", "--host", "0.0.0.0", "--port", "1832"]

# Compose Watch needs write access only in the development target.
FROM runtime AS development
USER root
RUN chown -R 1000:1000 /app
USER 1000:1000

FROM runtime AS production

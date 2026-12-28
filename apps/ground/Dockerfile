FROM --platform=$BUILDPLATFORM python:3.12-slim AS dependencies
ARG TARGETARCH
COPY apps/ground/requirements.txt .
RUN case "$TARGETARCH" in amd64) arch=x86_64 ;; arm64) arch=aarch64 ;; *) exit 1 ;; esac && \
    pip install --no-cache-dir --no-compile --only-binary=:all: \
      --platform "manylinux2014_$arch" --platform "manylinux_2_28_$arch" \
      --platform "manylinux_2_34_$arch" --target /deps -r requirements.txt

FROM python:3.12-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY packages/media/whip.py ./
COPY packages/telemetry/battery.py ./
COPY --from=dependencies /deps/ /usr/local/lib/python3.12/site-packages/
COPY apps/ground/src/ ./
COPY packages/telemetry/flight.py ./
COPY packages/telemetry/host_metrics.py ./
USER 1000:1000
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
CMD ["python", "publisher.py"]

# Compose Watch needs write access only in the development target.
FROM runtime AS development
USER root
RUN chown -R 1000:1000 /app
USER 1000:1000

FROM runtime AS production

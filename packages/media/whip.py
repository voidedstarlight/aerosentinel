import logging

import httpx
from aiortc import RTCConfiguration, RTCPeerConnection, RTCRtpSender, RTCSessionDescription

log = logging.getLogger(__name__)


async def send_video(video, endpoint, tls, auth, stop, report, close_capture=None):
    peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    failure = None

    @peer.on("connectionstatechange")
    def connection_changed():
        nonlocal failure
        if peer.connectionState == "connected" and not stop.is_set():
            log.info("WebRTC connected")
            report("live")
        elif peer.connectionState in {"failed", "closed"} and not stop.is_set():
            failure = f"WebRTC connection {peer.connectionState}"
            stop.set()

    @video.on("ended")
    def capture_ended():
        nonlocal failure
        if not stop.is_set():
            failure = "Capture device stopped producing video"
            stop.set()

    session = None
    async with httpx.AsyncClient(verify=tls, auth=auth, timeout=5, trust_env=False) as http:
        try:
            if stop.is_set():
                return
            transceiver = peer.addTransceiver(video, direction="sendonly")
            transceiver.setCodecPreferences([
                codec for codec in RTCRtpSender.getCapabilities("video").codecs
                if codec.mimeType == "video/H264"
            ])
            await peer.setLocalDescription(await peer.createOffer())
            if stop.is_set():
                return
            response = await http.post(
                endpoint,
                content=peer.localDescription.sdp,
                headers={"Content-Type": "application/sdp"},
            )
            response.raise_for_status()
            if response.status_code != 201:
                raise RuntimeError(f"Expected WHIP 201, got {response.status_code}")

            location = response.url.join(response.headers["Location"])
            if location.userinfo or (location.scheme, location.host, location.port) != (
                endpoint.scheme, endpoint.host, endpoint.port
            ):
                raise RuntimeError("WHIP session URL points outside the configured server")
            session = location

            if not stop.is_set():
                await peer.setRemoteDescription(
                    RTCSessionDescription(sdp=response.text, type="answer")
                )
                await stop.wait()
            if failure:
                raise RuntimeError(failure)
        finally:
            stop.set()
            if close_capture:
                close_capture()
            try:
                if session is not None:
                    response = await http.delete(session)
                    if response.status_code != 404:
                        response.raise_for_status()
            except httpx.HTTPError as exc:
                log.warning("Could not delete WHIP session: %s", exc)
            finally:
                await peer.close()

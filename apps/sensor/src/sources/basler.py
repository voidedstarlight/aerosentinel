import asyncio
import logging
import time

from . import Source


class Basler(Source):
    description = "Basler camera"
    name = "basler"
    streamable = True
    status = "starting"

    def is_installed(self):
        from pypylon import genicam, pylon
        self.factory = pylon.TlFactory.GetInstance()
        self.usb = next((d for d in self.factory.EnumerateDevices()
                         if d.GetDeviceClass() == "BaslerUsb"), None)
        if self.usb is None:
            return False
        try:
            model = self.usb.GetModelName()
            if model:
                self.description = f"Basler {model}"
        except genicam.GenericException as error:
            logging.warning("Cannot read Basler model: %s", error)
        return True

    def capture(self, stop):
        from pypylon import pylon
        from av import VideoFrame
        converter = pylon.ImageFormatConverter()
        converter.OutputPixelFormat = pylon.PixelType_BGR8packed
        with pylon.InstantCamera(self.factory.CreateDevice(self.usb)) as camera:
            camera.AcquisitionFrameRateEnable.Value = True
            camera.AcquisitionFrameRate.Value = 15.0
            camera.StartGrabbing(pylon.GrabStrategy_LatestImageOnly)
            while not stop.is_set():
                with camera.RetrieveResult(2000, pylon.TimeoutHandling_ThrowException) as result:
                    if not result.GrabSucceeded():
                        raise RuntimeError(result.ErrorDescription)
                    image = converter.Convert(result)
                    frame = VideoFrame.from_ndarray(image.Array, format="bgr24")
                    self.latest = (time.monotonic_ns(), frame)
                    self.status = "ready"

    async def run(self, raise_incident):
        from threading import Event
        stop = Event()
        try:
            while True:
                try:
                    await asyncio.to_thread(self.capture, stop)
                except Exception:
                    self.status = "fault"
                    logging.exception("Basler capture failed")
                    await asyncio.sleep(5)
        finally:
            stop.set()

    def track(self):
        from aiortc import VideoStreamTrack
        from fractions import Fraction
        source = self

        class Preview(VideoStreamTrack):
            previous = 0

            async def recv(self):
                while source.status == "ready":
                    stamp, frame = source.latest
                    if stamp != self.previous:
                        self.previous = stamp
                        preview = await asyncio.to_thread(frame.reformat, 960, 600, "yuv420p")
                        preview.pts = stamp * 90000 // 10**9
                        preview.time_base = Fraction(1, 90000)
                        return preview
                    await asyncio.sleep(0.01)
                self.stop()
                from aiortc.mediastreams import MediaStreamError
                raise MediaStreamError

        return Preview()

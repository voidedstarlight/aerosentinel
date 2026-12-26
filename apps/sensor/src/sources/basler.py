import asyncio
import logging
import time

from . import Source
from .preview import preview_track


class Basler(Source):
    description = "Basler camera"
    name = "basler"
    streamable = True
    recording_type = "fixed_visible"
    preview_size = (960, 600)
    aspect_ratio = preview_size[0] / preview_size[1]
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
                    flipped = image.Array[::-1, ::-1].copy()
                    frame = VideoFrame.from_ndarray(flipped, format="bgr24")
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
        return preview_track(self, lambda frame: frame.reformat(*self.preview_size, format="yuv420p"))

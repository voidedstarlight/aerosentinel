import asyncio
import logging
import time

from . import Source
from .person import PersonDetector
from .preview import preview_track


class Basler(Source):
    description = "Basler camera"
    name = "basler"
    streamable = True
    recording_title = "Visible-light recording"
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

    @staticmethod
    def configure_exposure(camera):
        from pypylon import genicam

        nodes = camera.GetNodeMap()
        auto = nodes.GetNode("ExposureAuto")
        if not genicam.IsWritable(auto) or "Continuous" not in auto.Symbolics:
            logging.warning("Basler continuous auto exposure unavailable")
            return

        def set_feature(name, value):
            node = nodes.GetNode(name)
            if genicam.IsWritable(node):
                node.Value = value

        try:
            auto.Value = "Off"
            set_feature("ExposureMode", "Timed")
            # USB models use either SFNC ROI names or the older AOI names.
            set_feature("AutoFunctionROISelector", "ROI1")
            set_feature("AutoFunctionROIUseBrightness", True)
            set_feature("AutoFunctionAOISelector", "AOI1")
            set_feature("AutoFunctionAOIUsageIntensity", True)
            set_feature("AutoTargetBrightness", 0.5)
            set_feature("AutoTargetValue", 128)
            for name in ("AutoExposureTimeUpperLimit", "AutoExposureTimeAbsUpperLimit"):
                limit = nodes.GetNode(name)
                if genicam.IsWritable(limit):
                    # Leave time for readout in the 66.7 ms acquisition period.
                    limit.Value = max(limit.Min, min(limit.Max, 50_000.0))
                    break
        except genicam.GenericException as error:
            logging.warning("Basler auto exposure settings: %s", error)
        try:
            auto.Value = "Continuous"
        except genicam.GenericException as error:
            logging.warning("Cannot enable Basler auto exposure: %s", error)

    def capture(self, stop):
        from pypylon import pylon
        converter = pylon.ImageFormatConverter()
        converter.OutputPixelFormat = pylon.PixelType_BGR8packed
        with pylon.InstantCamera(self.factory.CreateDevice(self.usb)) as camera:
            camera.ReverseX.Value = True
            camera.ReverseY.Value = True
            camera.AcquisitionFrameRateEnable.Value = True
            camera.AcquisitionFrameRate.Value = 15.0
            self.configure_exposure(camera)
            camera.StartGrabbing(pylon.GrabStrategy_LatestImageOnly)
            while not stop.is_set():
                with camera.RetrieveResult(2000, pylon.TimeoutHandling_ThrowException) as result:
                    if not result.GrabSucceeded():
                        raise RuntimeError(result.ErrorDescription)
                    image = converter.Convert(result)
                    pixels = image.Array.copy()
                    self.latest = (time.monotonic_ns(), pixels)
                    self.detection_image = pixels
                    self.status = "ready"

    async def run(self, raise_incident):
        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(self.capture_loop())
            tasks.create_task(self.detect_people(raise_incident))

    async def detect_people(self, raise_incident):
        while True:
            try:
                detector = await asyncio.to_thread(PersonDetector)
                await self.monitor(detector, raise_incident)
            except Exception:
                logging.exception("Basler person detection failed, retrying in 5 seconds")
                await asyncio.sleep(5)

    async def monitor(self, detector, raise_incident):
        previous = None
        active = False
        hits = misses = 0
        next_sample = time.monotonic()
        while True:
            await asyncio.sleep(max(0, next_sample - time.monotonic()))
            next_sample = time.monotonic() + 1 / 3
            if self.status != "ready":
                active = False
                hits = misses = 0
                continue
            image = self.detection_image
            if image is previous:
                continue
            previous = image
            data = await asyncio.to_thread(detector.detect, image)
            if data is None:
                hits = 0
                misses += 1
                if misses >= 3:
                    active = False
                continue
            misses = 0
            hits += 1
            if hits >= 2 and not active:
                raise_incident(
                    source_id=self.name,
                    source_type="visible",
                    observation_type="visible.person_detected",
                    data=data,
                    rule_revision="yolo11n-ncnn-v2",
                )
                active = True

    async def capture_loop(self):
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

    def track(self, *, live=False):
        import cv2

        return preview_track(self, lambda pixels: cv2.resize(pixels, self.preview_size), live)

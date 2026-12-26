from pathlib import Path

import cv2
import numpy as np


INPUT_WIDTH = 640
INPUT_HEIGHT = 416
CONFIDENCE = 0.5


class PersonDetector:
    def __init__(self):
        import ncnn

        model = Path(__file__).with_name("yolo11n")
        self.net = ncnn.Net()
        self.net.opt.num_threads = 1
        if self.net.load_param(str(model / "model.ncnn.param")) or self.net.load_model(
            str(model / "model.ncnn.bin")
        ):
            raise RuntimeError("Cannot load YOLO11n NCNN model")

    def detect(self, image):
        import ncnn

        height, width = image.shape[:2]
        scale = min(INPUT_WIDTH / width, INPUT_HEIGHT / height)
        w, h = round(width * scale), round(height * scale)
        left, top = (INPUT_WIDTH - w) // 2, (INPUT_HEIGHT - h) // 2
        padded = np.full((INPUT_HEIGHT, INPUT_WIDTH, 3), 114, dtype=np.uint8)
        cv2.resize(image, (w, h), dst=padded[top:top+h, left:left+w])
        pixels = ncnn.Mat.from_pixels(
            padded, ncnn.Mat.PixelType.PIXEL_BGR2RGB, INPUT_WIDTH, INPUT_HEIGHT
        )
        pixels.substract_mean_normalize([], [1 / 255] * 3)
        with self.net.create_extractor() as extractor:
            if extractor.input("in0", pixels):
                raise RuntimeError("YOLO11n input failed")
            status, output = extractor.extract("out0")
            if status:
                raise RuntimeError("YOLO11n inference failed")
            return decode(np.asarray(output), left, top, w, h)


def decode(output, left, top, width, height):
    # YOLO11 exports center x/y, width, height, then COCO scores with person first.
    candidates = output[:5, output[4] > CONFIDENCE].T
    if not len(candidates):
        return None
    centers = candidates[:, :2] - [left, top]
    half = candidates[:, 2:4] / 2
    size = [width, height]
    start = np.clip((centers - half) / size, 0, 1)
    end = np.clip((centers + half) / size, 0, 1)
    valid = (end > start).all(axis=1)
    boxes = np.column_stack((start, end - start))[valid].tolist()
    scores = candidates[valid, 4].tolist()
    if not boxes:
        return None
    keep = cv2.dnn.NMSBoxes(boxes, scores, CONFIDENCE, 0.45)[:256]
    return {
        "count": len(keep),
        "confidence": max(scores),
        "bounding_boxes": [
            dict(zip(("x", "y", "width", "height"), boxes[i])) for i in keep
        ],
    }

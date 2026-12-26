import asyncio


def preview_track(source, render):
    from aiortc import VideoStreamTrack
    from fractions import Fraction

    class Preview(VideoStreamTrack):
        previous = 0

        async def recv(self):
            while self.readyState == "live" and source.status == "ready":
                stamp, frame = source.latest
                if stamp != self.previous:
                    self.previous = stamp
                    preview = await asyncio.to_thread(render, frame)
                    preview.pts = stamp * 90000 // 10**9
                    preview.time_base = Fraction(1, 90000)
                    return preview
                await asyncio.sleep(0.01)
            self.stop()
            from aiortc.mediastreams import MediaStreamError
            raise MediaStreamError

    return Preview()

from abc import ABC, abstractmethod
from importlib import import_module
from inspect import isabstract, isclass
from pkgutil import iter_modules


class Source(ABC):
    mock = False
    streamable = False
    recording_type = None
    recording_title: str | None = None
    aspect_ratio: float | None = None
    status = "ready"
    stream = "idle"
    stream_fps = 0.2
    name: str
    description: str

    @abstractmethod
    def is_installed(self):
        """Return whether this source is available on the node."""

    @abstractmethod
    async def run(self, raise_incident):
        """Monitor the source until cancelled."""


def installed_sources():
    for entry in iter_modules(__path__, prefix=__name__ + "."):
        module = import_module(entry.name)
        for cls in vars(module).values():
            if (isclass(cls) and cls.__module__ == module.__name__
                    and issubclass(cls, Source) and not isabstract(cls)):
                source = cls()
                if source.is_installed():
                    yield source

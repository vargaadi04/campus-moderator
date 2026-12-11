import asyncio
import logging
import signal
from time import perf_counter

from aiohttp import web

from .config import ConfigError, contract_directory, read_settings
from .inference.classifier import Classifier
from .inference.fake import FakeClassifier
from .inference.huggingface import HuggingFaceClassifier
from .logging import configure_logging, logger
from .messaging.broker import Broker, load_topology
from .messaging.contracts import Contracts
from .messaging.processor import Processor


async def serve() -> None:
    settings = read_settings()
    configure_logging(settings.log_level)
    directory = contract_directory()
    contracts = Contracts(directory)
    topology = load_topology(directory)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, stop.set)
    broker: Broker | None = None

    async def health(_: web.Request) -> web.Response:
        return web.json_response({"status": "ok"})

    async def ready(_: web.Request) -> web.Response:
        available = broker is not None and broker.ready and not stop.is_set()
        return web.json_response(
            {"status": "ready" if available else "unavailable"}, status=200 if available else 503
        )

    app = web.Application()
    app.router.add_get("/health", health)
    app.router.add_get("/ready", ready)
    runner = web.AppRunner(app, access_log=None, handle_signals=False)
    await runner.setup()
    try:
        await web.TCPSite(runner, settings.health_host, settings.health_port).start()
        start = perf_counter()
        classifier: Classifier
        if settings.fake_model:
            classifier = FakeClassifier()
        else:
            classifier = await asyncio.to_thread(HuggingFaceClassifier, settings)
        logger.info(
            "model_loaded",
            extra={
                "fields": {
                    "durationMs": round((perf_counter() - start) * 1000),
                    "model": classifier.name,
                    "revision": classifier.revision,
                    "policyVersion": settings.policy.version,
                }
            },
        )
        processor = Processor(classifier, settings.policy, contracts, settings.retry_limit)
        broker = Broker(settings, topology, processor)
        await broker.run(stop)
    finally:
        await runner.cleanup()
        for signum in (signal.SIGTERM, signal.SIGINT):
            loop.remove_signal_handler(signum)


def main() -> None:
    try:
        asyncio.run(serve())
    except ConfigError as error:
        configure_logging("error")
        logger.error("invalid_worker_configuration", extra={"fields": {"setting": str(error)}})
        raise SystemExit(1) from None
    except Exception:
        logger.log(
            logging.ERROR, "worker_startup_failed", extra={"fields": {"code": "WORKER_UNAVAILABLE"}}
        )
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()

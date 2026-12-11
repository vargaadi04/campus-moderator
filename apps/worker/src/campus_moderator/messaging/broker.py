import asyncio
import json
from pathlib import Path
from typing import TypedDict, cast
from urllib.parse import parse_qsl, urlencode, urlsplit
from uuid import uuid4

import aio_pika
from aio_pika import ExchangeType, Message
from aio_pika.abc import AbstractChannel, AbstractConnection
from pamqp.commands import Basic
from pamqp.common import FieldTable

from ..config import Settings
from ..logging import logger
from .processor import Destination, Processor


class Topology(TypedDict):
    exchange: str
    retryExchange: str
    deadExchange: str
    retryDelaysMs: list[int]
    deliveryLimit: int
    routes: dict[str, str]


def load_topology(contracts: Path) -> Topology:
    return cast(Topology, json.loads((contracts / "topology.v1.json").read_text(encoding="utf-8")))


async def declare_topology(channel: AbstractChannel, settings: Topology) -> None:
    exchange = await channel.declare_exchange(
        settings["exchange"], ExchangeType.DIRECT, durable=True
    )
    dead = await channel.declare_exchange(
        settings["deadExchange"], ExchangeType.DIRECT, durable=True
    )
    retry = await channel.declare_exchange(
        settings["retryExchange"], ExchangeType.DIRECT, durable=True
    )
    for route in settings["routes"].values():
        quorum: FieldTable = {"x-queue-type": "quorum"}
        forwarding: FieldTable = {
            **quorum,
            "x-overflow": "reject-publish",
            "x-dead-letter-strategy": "at-least-once",
            "x-dead-letter-routing-key": route,
        }
        dead_queue = await channel.declare_queue(
            f"campus.moderation.{route}.dead.v1", durable=True, arguments=quorum
        )
        await dead_queue.bind(dead, route)
        queue = await channel.declare_queue(
            f"campus.moderation.{route}.v1",
            durable=True,
            arguments={
                **forwarding,
                "x-dead-letter-exchange": dead.name,
                "x-delivery-limit": settings["deliveryLimit"],
            },
        )
        await queue.bind(exchange, route)
        for index, delay in enumerate(settings["retryDelaysMs"], start=1):
            scheduled = await channel.declare_queue(
                f"campus.moderation.{route}.retry.{index}.v1",
                durable=True,
                arguments={
                    **forwarding,
                    "x-dead-letter-exchange": exchange.name,
                    "x-message-ttl": delay,
                },
            )
            await scheduled.bind(retry, f"{route}.{index}")


class Broker:
    def __init__(self, settings: Settings, topology: Topology, processor: Processor) -> None:
        self.settings = settings
        self.topology = topology
        self.processor = processor
        self._channels: tuple[AbstractChannel, ...] = ()

    @property
    def ready(self) -> bool:
        return bool(self._channels) and all(not channel.is_closed for channel in self._channels)

    async def run(self, stop: asyncio.Event) -> None:
        delay = 1
        while not stop.is_set():
            try:
                await self._session(stop)
                delay = 1
            except Exception:
                logger.warning(
                    "worker_broker_disconnected",
                    extra={
                        "fields": {
                            "code": "AMQP_SESSION_INTERRUPTED",
                        }
                    },
                )
            if stop.is_set():
                break
            try:
                await asyncio.wait_for(stop.wait(), delay)
            except TimeoutError:
                delay = min(delay * 2, 15)

    async def _session(self, stop: asyncio.Event) -> None:
        connection: AbstractConnection | None = None
        try:
            url = urlsplit(self.settings.amqp_url)
            options = dict(parse_qsl(url.query))
            options.setdefault("heartbeat", "10")
            async with asyncio.timeout(self.settings.connect_timeout):
                connection = await aio_pika.connect(url._replace(query=urlencode(options)).geturl())
                publisher = await connection.channel(publisher_confirms=True, on_return_raises=True)
                consumer = await connection.channel(publisher_confirms=False)
                await declare_topology(publisher, self.topology)
                await consumer.set_qos(prefetch_count=self.settings.prefetch)
                exchange = await publisher.get_exchange(self.topology["exchange"], ensure=False)
                retries = await publisher.get_exchange(self.topology["retryExchange"], ensure=False)
                request_route = self.topology["routes"]["request"]
                result_route = self.topology["routes"]["result"]
                queue = await consumer.get_queue(
                    f"campus.moderation.{request_route}.v1", ensure=False
                )

            async def publish(destination: Destination, body: bytes, retry_count: int) -> None:
                target, key = (
                    (exchange, result_route)
                    if destination == "result"
                    else (retries, f"{request_route}.{retry_count}")
                )
                confirmation = await target.publish(
                    Message(
                        body,
                        message_id=str(uuid4()),
                        content_type="application/json",
                        delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                        headers={"campus-retries": retry_count},
                    ),
                    key,
                    mandatory=True,
                    timeout=self.settings.confirm_timeout,
                )
                if not isinstance(confirmation, Basic.Ack):
                    raise RuntimeError("Publication was not confirmed")

            stopping = asyncio.create_task(stop.wait())
            try:
                async with queue.iterator() as deliveries:
                    self._channels = (consumer, publisher)
                    publisher_closed = asyncio.ensure_future(publisher.closed())
                    logger.info("worker_broker_connected")
                    while not stop.is_set():
                        wait_delivery = asyncio.create_task(anext(deliveries))
                        await asyncio.wait(
                            {wait_delivery, stopping, publisher_closed},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        if stopping.done() or publisher_closed.done():
                            wait_delivery.cancel()
                            await asyncio.gather(wait_delivery, return_exceptions=True)
                            break
                        try:
                            message = wait_delivery.result()
                        except StopAsyncIteration:
                            break
                        await self.processor.process(message, publish)
            finally:
                self._channels = ()
                stopping.cancel()
                await asyncio.gather(stopping, return_exceptions=True)
        finally:
            if connection is not None:
                await connection.close()

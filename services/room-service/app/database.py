from sqlalchemy import inspect, text
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase

from app.config import Settings


class Base(DeclarativeBase):
    pass


def create_engine_and_session_factory(
    settings: Settings,
) -> tuple[AsyncEngine, async_sessionmaker[AsyncSession]]:
    kwargs: dict = {"echo": settings.sql_echo, "pool_pre_ping": True}

    # SQLite is used by the test suite. In-memory databases need a single shared
    # connection, otherwise every session sees a different empty database.
    if settings.database_url.startswith("sqlite"):
        from sqlalchemy.pool import StaticPool

        kwargs["connect_args"] = {"timeout": 30}
        if ":memory:" in settings.database_url:
            kwargs["poolclass"] = StaticPool
            kwargs["connect_args"] = {
                "check_same_thread": False,
                "timeout": 30,
            }

    engine = create_async_engine(settings.database_url, **kwargs)
    session_factory = async_sessionmaker(
        engine,
        class_=AsyncSession,
        expire_on_commit=False,
    )
    return engine, session_factory


async def ensure_schema(engine: AsyncEngine) -> None:
    """Add columns introduced after the first release to an existing database.

    ``Base.metadata.create_all`` only creates missing tables, so an already
    populated room.db needs an explicit migration for new non-null columns.
    """

    def existing_columns(sync_connection) -> set[str]:
        inspector = inspect(sync_connection)
        if "rooms" not in inspector.get_table_names():
            return set()
        return {column["name"] for column in inspector.get_columns("rooms")}

    async with engine.begin() as connection:
        columns = await connection.run_sync(existing_columns)
        if not columns or "censorship_enabled" in columns:
            return
        await connection.execute(
            text(
                "ALTER TABLE rooms "
                "ADD COLUMN censorship_enabled BOOLEAN NOT NULL DEFAULT FALSE"
            )
        )

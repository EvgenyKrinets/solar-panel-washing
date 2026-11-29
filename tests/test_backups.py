import asyncio
import json
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

import yaml
from homeassistant.core import HassJob, HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.event import async_track_time_change
from homeassistant.helpers.service import _SERVICES_SCHEMA
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from custom_components import solar_panel_washing_dashboard as washing
from custom_components.solar_panel_washing_dashboard import settings_storage as controller


class BackupTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.hass = HomeAssistant(directory.name)
        self.addAsyncCleanup(self.hass.async_stop, force=True)

    async def _setup_water(self):
        for index, entity_id in enumerate(washing._WATER_ENTITIES, start=1):
            self.hass.states.async_set(entity_id, str(index))
        with patch.object(washing, "async_track_time_change", wraps=async_track_time_change) as tracker:
            await washing._setup_water_snapshots(self.hass)
        tracker.assert_called_once()
        args, kwargs = tracker.call_args
        self.assertEqual(kwargs, {"hour": 6, "minute": 0, "second": 0})
        self.addCleanup(self.hass.data[washing._SNAPSHOT_KEY]["unsub"])
        return HassJob(args[1])

    async def test_scheduled_job_on_ha_loop_preserves_history_and_deduplicates(self):
        older = {"date": "2026-11-28", "time": "2026-11-28T06:00:00+02:00",
                 "values": [1] * 7, "source": "daily"}
        await Store(self.hass, 1, washing._SNAPSHOT_KEY).async_save([older])
        scheduled = await self._setup_water()
        now = datetime(2026, 11, 29, 6, tzinfo=ZoneInfo("Asia/Jerusalem"))
        with patch.object(dt_util, "now", return_value=now):
            await asyncio.gather(
                self.hass.async_run_hass_job(scheduled, now),
                self.hass.async_run_hass_job(scheduled, now),
                self.hass.services.async_call(washing.DOMAIN, "save_water_snapshot", blocking=True),
            )
        saved = await Store(self.hass, 1, washing._SNAPSHOT_KEY).async_load()
        self.assertEqual(saved[0], older)
        self.assertCountEqual([entry["source"] for entry in saved[1:]], ["daily", "manual"])
        for entry in saved[1:]:
            self.assertEqual(entry["date"], "2026-11-29")
            self.assertEqual(entry["values"], list(range(1, 8)))

    async def test_incomplete_water_snapshot_can_be_retried(self):
        scheduled = await self._setup_water()
        now = dt_util.now()
        entity_id = washing._WATER_ENTITIES[-1]
        for value in ("unavailable", "nan", "-1"):
            self.hass.states.async_set(entity_id, value)
            with self.assertLogs(washing.__name__, level="WARNING"):
                await self.hass.async_run_hass_job(scheduled, now)
            with self.assertLogs(washing.__name__, level="WARNING"), self.assertRaises(HomeAssistantError):
                await self.hass.services.async_call(washing.DOMAIN, "save_water_snapshot", blocking=True)
        self.assertEqual(self.hass.data[washing._SNAPSHOT_KEY]["snapshots"], [])
        self.hass.states.async_set(entity_id, "7")
        await self.hass.async_run_hass_job(scheduled, now)
        saved = await Store(self.hass, 1, washing._SNAPSHOT_KEY).async_load()
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0]["values"][-1], 7)

    async def _setup_controller(self):
        self.hass.states.async_set(controller._READY, "on")
        self.hass.states.async_set(controller._WASHING_STATUS, "Ready")
        for entity_id in (controller._WASHING_ACTIVE, *controller._RELAYS):
            self.hass.states.async_set(entity_id, "off")
        for entity_id, kind in controller._SETTINGS.items():
            self.hass.states.async_set(entity_id, {"switch": "off", "select": "Water", "number": "2"}[kind])
        for index, entity_id in enumerate(controller._COUNTERS, start=1):
            self.hass.states.async_set(entity_id, str(index))
        await controller.async_setup_settings_sync(self.hass)
        await self.hass.async_block_till_done()
        data = self.hass.data[controller._STORE_KEY]
        for unsubscribe in data["unsub"]:
            self.addCleanup(unsubscribe)
        return data["snapshot"]

    async def test_incomplete_settings_backup_does_not_replace_saved_copy(self):
        saved = await self._setup_controller()
        self.assertEqual(len(saved["settings"]), 45)
        self.assertEqual(len(saved["counters"]), 7)
        self.hass.states.async_set(controller._COUNTERS[-1], "unavailable")
        with self.assertRaises(HomeAssistantError):
            await self.hass.services.async_call(washing.DOMAIN, "save_settings", blocking=True)
        self.assertEqual(await Store(self.hass, 1, controller._STORE_KEY).async_load(), saved)

    async def test_restore_refuses_active_or_unknown_outputs_and_waits_for_ack(self):
        saved = await self._setup_controller()
        calls = []

        async def esp_service(call):
            calls.append(call.service)
            if call.service.endswith("prepare_restore"):
                self.hass.states.async_set(controller._READY, "off")
            if call.service.endswith("finish_restore"):
                self.hass.states.async_set(controller._READY, "on")

        for name in ("prepare_restore", "restore_water_counters", "finish_restore"):
            self.hass.services.async_register("esphome", f"solar_panel_washing_{name}", esp_service)

        async def setting_service(call):
            calls.append(call.data["entity_id"])

        for domain, service in (("switch", "turn_off"), ("select", "select_option"), ("number", "set_value")):
            self.hass.services.async_register(domain, service, setting_service)

        historical = {"settings": saved["settings"], "counters": saved["counters"], "recorded_at": saved["saved_at"]}
        for entity_id, state in ((controller._WASHING_ACTIVE, "on"), (controller._RELAYS[0], "unavailable")):
            self.hass.states.async_set(entity_id, state)
            with self.assertRaises(HomeAssistantError):
                await self.hass.services.async_call(washing.DOMAIN, "restore_historical_state", historical, blocking=True)
            self.hass.states.async_set(entity_id, "off")
        with self.assertRaises(HomeAssistantError):
            await self.hass.services.async_call(washing.DOMAIN, "restore_historical_state",
                                                {**historical, "counters": [1]}, blocking=True)
        self.assertEqual(calls, [])
        with patch.object(controller, "asyncio", SimpleNamespace(sleep=AsyncMock())):
            await self.hass.services.async_call(washing.DOMAIN, "restore_historical_state", historical, blocking=True)
        self.assertEqual(calls[0], "solar_panel_washing_prepare_restore")
        self.assertEqual(calls[-3:], ["solar_panel_washing_restore_water_counters",
                                      "switch.solar_panel_washing_automatic_wash_start",
                                      "solar_panel_washing_finish_restore"])
        new = await Store(self.hass, 1, controller._STORE_KEY).async_load()
        self.assertEqual(new["restored_from"], saved["saved_at"])


class MetadataTests(TestCase):
    def test_home_assistant_schema_localizations_and_versions_agree(self):
        root = Path(__file__).resolve().parents[1]
        component = Path(washing.__file__).parent
        services = _SERVICES_SCHEMA(yaml.safe_load((component / "services.yaml").read_text()))
        self.assertEqual(set(services), {"save_water_snapshot", "save_settings", "restore_settings", "restore_historical_state"})
        base = json.loads((component / "strings.json").read_text())
        for language in ("en", "ru", "he"):
            translated = json.loads((component / "translations" / f"{language}.json").read_text())
            self.assertEqual(set(translated["services"]), set(services))
            self.assertEqual(set(translated["exceptions"]), set(base["exceptions"]))
            self.assertEqual(set(translated["services"]["restore_historical_state"]["fields"]),
                             set(services["restore_historical_state"]["fields"]))
        version = (root / "VERSION").read_text().strip()
        self.assertEqual(json.loads((component / "manifest.json").read_text())["version"], version)
        self.assertIn(f"/v{version}/solar-panel-washing.js", (component / "__init__.py").read_text())
        javascript = (component / "solar-panel-washing.js").read_text()
        self.assertIn(f"v{version}", javascript)
        for filename in ("solar-panel-washing.js", "solar-panel-washing-card.js"):
            self.assertEqual((root / filename).read_text(), javascript)

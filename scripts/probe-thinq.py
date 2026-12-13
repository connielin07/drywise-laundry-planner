"""List the LG washer capabilities visible to a PAT. Performs only reads."""

import argparse
import asyncio
from getpass import getpass
from uuid import UUID, uuid4

from aiohttp import ClientSession
from thinqconnect.thinq_api import ThinQApi


LOCATIONS = {
    "DEVICE_WASHER": "MAIN",
    "DEVICE_WASHCOMBO_MAIN": "MAIN",
    "DEVICE_WASHCOMBO_MINI": "MINI",
    "DEVICE_WASHTOWER": "WASHER",
    "DEVICE_WASHTOWER_WASHER": "WASHER",
}


def section(value, location):
    if isinstance(value, list):
        return next((item for item in value if item.get("location", {}).get("locationName") == location), {})
    if isinstance(value, dict):
        return value.get(location.lower(), value)
    return {}


async def probe(client_id):
    token = getpass("LG personal access token (hidden): ").strip()
    if not token:
        raise SystemExit("An LG personal access token is required.")
    async with ClientSession() as session:
        client = ThinQApi(session=session, access_token=token, country_code="TW", client_id=client_id)
        devices = await client.async_get_device_list()
        if not isinstance(devices, list):
            raise SystemExit("LG did not return a device list.")
        found = False
        for entry in devices:
            info = entry.get("deviceInfo", {})
            location = LOCATIONS.get(info.get("deviceType"))
            if not location:
                continue
            found = True
            device_id = entry["deviceId"]
            print(f'{info.get("modelName") or "Model not reported"} ({info["deviceType"]})')
            profile, state = await asyncio.gather(
                client.async_get_device_profile(device_id), client.async_get_device_status(device_id),
            )
            capabilities = section((profile or {}).get("property"), location)
            current = section(state, location)
            operation = capabilities.get("operation", {}).get("washerOperationMode", {})
            reports_state = "currentState" in capabilities.get("runState", {})
            supports_start = "w" in (operation.get("mode") or []) and "START" in (operation.get("value", {}).get("w") or [])
            remote = current.get("remoteControlEnable", {}).get("remoteControlEnabled")
            print("  Reports cycle state:", reports_state)
            print("  Current state:", current.get("runState", {}).get("currentState", "unreported"))
            print("  Reports remote-start readiness:", remote is not None)
            print("  Remote-start value:", remote)
            print("  START listed as writable:", supports_start)
        if not found:
            print("The account returned no recognized washers.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client-id", type=UUID, default=uuid4(), help="Reuse the same UUID for repeated checks.")
    args = parser.parse_args()
    try:
        asyncio.run(probe(str(args.client_id)))
    except (ValueError, KeyError, RuntimeError, OSError) as error:
        raise SystemExit(f"ThinQ capability check failed ({type(error).__name__}).") from None
    except Exception as error:
        code = getattr(error, "code", None)
        raise SystemExit(f"ThinQ capability check failed (LG error {code or 'unknown'}).") from None

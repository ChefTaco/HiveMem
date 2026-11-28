"""Official Python SDK for HiveMem."""

from hivemem_sdk.client import AsyncHiveMemClient, HiveMemClient
from hivemem_sdk.context import ContextPackage
from hivemem_sdk.errors import HiveMemError, HiveMemHTTPError
from hivemem_sdk.webhooks import sign_webhook_body, verify_webhook_signature

# Kept equal to pyproject.toml (tests/test_parity.py checks it).
__version__ = "1.4.0"

__all__ = [
    "AsyncHiveMemClient",
    "ContextPackage",
    "HiveMemClient",
    "HiveMemError",
    "HiveMemHTTPError",
    "__version__",
    "sign_webhook_body",
    "verify_webhook_signature",
]

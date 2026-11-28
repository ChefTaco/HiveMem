# Releasing the HiveMem Python SDK

The Python SDK (`hivemem-sdk` in `pyproject.toml`, import `hivemem_sdk`) is not published to
PyPI and has no publish workflow. A release is a git tag on this repository, which users install
with pip:

```bash
pip install "hivemem-sdk @ git+https://github.com/ChefTaco/HiveMem@python-sdk-vX.Y.Z#subdirectory=sdks/python"
```

Tags `python-sdk-vX.Y.Z` are separate from the server image tags (`vX.Y.Z`) and the TypeScript
SDK tags (`sdk-vX.Y.Z`); pushing one runs no workflow.

## Versions

The version follows semantic versioning. Its minor number names the TypeScript SDK release whose
methods and options it covers (1.4.x covers `@hivemagnus/hivemem-sdk` 1.4.x;
`tests/test_parity.py` checks the method names). Patch releases are independent. Python-only
additions that the TypeScript SDK lacks do not move the minor number by themselves.

## Steps

1. Bump `version` in `sdks/python/pyproject.toml` and `__version__` in
   `sdks/python/src/hivemem_sdk/__init__.py` (the tests require them to match), and describe the
   change in the root `CHANGELOG.md`. Merge that to `main`; CI runs the Python SDK tests.
2. Tag the merged commit and push the tag:

   ```sh
   git tag python-sdk-vX.Y.Z
   git push origin python-sdk-vX.Y.Z
   ```

## Publishing to PyPI later

Publishing would need a workflow like `.github/workflows/publish-sdk.yml`: a `python-sdk-v*`
tag trigger, a protected `pypi-publish` environment with a required reviewer, a check that the
tag matches `pyproject.toml`, the tests, then `python -m build` and PyPI trusted publishing
(OIDC), with no stored token. It also needs the `hivemem-sdk` project name on PyPI. That is an
owner decision; until then, the git tag is the release.

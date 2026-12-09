import os

from app.billing import service


def test_credit_packs_use_the_requested_ngn_amounts():
    assert service.PACKS == {
        "100": {"credits": 100, "amount_ngn": 140},
        "300": {"credits": 300, "amount_ngn": 400},
        "1000": {"credits": 1000, "amount_ngn": 1200},
        "7000": {"credits": 7000, "amount_ngn": 8100},
    }


def test_only_exact_pack_amounts_are_credited():
    assert service.package_for_amount("140.00") == service.PACKS["100"]
    assert service.package_for_amount(400) == service.PACKS["300"]
    assert service.package_for_amount(140.01) is None
    assert service.package_for_amount("8100.01") is None
    assert service.package_for_amount("invalid") is None


def test_esp32_plan_is_separate_from_ai_credit_packs():
    assert service.ESP32_COMPILE_PRICE_NGN == 15000
    assert service.ESP32_ACCESS_DURATION.days == 30
    assert service.package_for_amount(service.ESP32_COMPILE_PRICE_NGN) is None


def test_unsuccessful_provider_transactions_never_credit(monkeypatch):
    import asyncio

    async def no_schema():
        return None

    monkeypatch.setattr(service, "ensure_schema", no_schema)

    async def scenario():
        pending = await service.credit_verified_transaction({"id": "pending-1", "status": "pending"})
        failed = await service.credit_verified_transaction({"id": "failed-1", "status": "failed"})
        assert pending["status"] == "pending"
        assert failed["status"] == "failed"

    asyncio.run(scenario())


def test_webhook_signature_requires_configured_secret(monkeypatch):
    monkeypatch.setenv("FLW_SECRET_HASH", "test-webhook-secret")
    assert service.check_webhook_signature("test-webhook-secret")
    assert not service.check_webhook_signature("wrong")
    monkeypatch.setenv("FLW_SECRET_HASH", "")
    assert not service.check_webhook_signature("test-webhook-secret")

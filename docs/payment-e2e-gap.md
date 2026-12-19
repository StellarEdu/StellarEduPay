# Testnet payment end-to-end coverage

The existing `tests/e2e-payment-flow.test.js` exercises the payment flow with mocked Stellar and database services. A true testnet payment, Horizon detection, persisted balance/receipt, and delivered webhook still needs a dedicated opt-in integration environment.

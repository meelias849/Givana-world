# Bank API (not connected)
Today: members pay into the account Givana designated, report the reference and a receipt, and two staff members verify and approve.
After a signed agreement with a partner bank: register `engine.bankAdapters['<bank name>'] = { verify({ reference, amountMinor, number }) }`, keep the bank's keys only in server environment variables, and wire `verify` into the Admin check step of manual payments. That wiring is not built yet; no payment is approved automatically.

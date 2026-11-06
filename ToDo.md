# ToDo

Open business-logic issues in loan processing (found in code review, not yet fixed).

## 3. Late-approved loans are never disbursed but still charged interest

`disburseLoan` in `services/loan.service.js` only disburses when `StartDate === yesterday`.
If the admin approves after the start date, or the server is down that midnight,
the client never receives the funds, but the loan is Active and the interest job keeps charging.

**Proposed fix:** disburse any Active loan whose start date has passed and that has no
disbursement transaction yet (catch-up instead of exact-date match).

## 4. Monthly interest skips short months and missed runs

`processLoanInterest` in `services/loan.service.js` charges only when
`now.getDate() === startDate.getDate()`.

- A loan started on the 31st is never charged in Feb, Apr, Jun, Sep, Nov.
- A loan started on the 29th or 30th skips February.
- A missed midnight run skips that period permanently (same for bi-weekly `daysElapsed % 14 === 0`).

**Proposed fix:** clamp the due day to the last day of the month, and charge every period
that is due but not yet charged (track the last charged period).

## 5. "At Maturity" loans never charge interest

`processLoanInterest` skips `AT_MATURITY` and says interest is handled in `checkLoanMaturity`,
but the final payment there is `PrincipalAmount - balance` with no interest.
These loans are effectively interest-free.

**Blocked on:** the interest model decision in item 6.

## 6. Three different definitions of "amount owed"

| Where | Formula |
|---|---|
| `checkLoanPayoff`, transfer limit in `routes/client.js` | principal + accrued interest − paid |
| `checkLoanMaturity` | principal − paid |
| Periodic loans (monthly, bi-weekly, annual) | interest also withdrawn from chequing each period |

On periodic loans interest looks double-charged: once from chequing, and again inside the payoff amount.

**Decision needed:** how should loan interest work?

- **(a)** Interest is paid from chequing each period, and the loan balance tracks principal only.
  Payoff, transfer limit and maturity become `principal − paid`. "At Maturity" loans charge
  all interest in the final maturity payment.
- **(b)** Interest is added to the amount owed on the loan, and nothing is withdrawn
  from chequing each period. Payoff, transfer limit and maturity all use
  `principal + interest − paid`.

Once decided, use one shared `amountOwed(loan)` helper in all three places.

/**
 * Loan service
 * Handles loan-specific business logic
 */

const db = require('./database.service');
const accountService = require('./account.service');
const transactionService = require('./transaction.service');
const financialService = require('./financial.service');
const maturityLogger = require('./maturity-logger.service');
const { todayString, formatDate, addDays, addMonths, daysBetween, daysUntil } = require('../utils/dates');
const { ACCOUNT_TYPES, STATUS, TRANSACTION_TYPES, PAYMENT_FREQUENCIES, FINANCIAL_CONFIG } = require('./constants');

/** Round to cents */
const roundMoney = (amount) => Math.round(amount * 100) / 100;

/** Labels used in interest transaction descriptions */
const PAYMENT_FREQUENCY_LABELS = {
  [PAYMENT_FREQUENCIES.BI_WEEKLY]: 'Bi-weekly',
  [PAYMENT_FREQUENCIES.MONTHLY]: 'Monthly',
  [PAYMENT_FREQUENCIES.ANNUALLY]: 'Annual'
};

const loanService = {
  /**
   * Get loan by ID
   * @param {number} loanId - Loan ID (Account ID)
   * @returns {Promise<object|null>} Loan record
   */
  async getLoan(loanId) {
    return await db.queryOne(
      `SELECT a.*, u.Name, u.Surname, u.UserID, s.StatusName, pf.PaymentFrequencyName
       FROM Accounts a
       INNER JOIN Users u ON a.UserID = u.UserID
       INNER JOIN Status s ON a.StatusID = s.StatusID
       LEFT JOIN PaymentFrequencies pf ON a.PaymentFrequencyID = pf.PaymentFrequencyID
       WHERE a.AccountID = ? AND a.AccountTypeID = ?`,
      [loanId, ACCOUNT_TYPES.LOAN]
    );
  },

  /**
   * Get all loans for a user
   * @param {number} userId - User ID
   * @param {boolean} activeOnly - Only return active loans (excludes paid off)
   * @returns {Promise<Array>} Array of loans
   */
  async getUserLoans(userId, activeOnly = false) {
    if (activeOnly) {
      return await db.queryMany(
        `SELECT a.*, s.StatusName, pf.PaymentFrequencyName
         FROM Accounts a
         INNER JOIN Status s ON a.StatusID = s.StatusID
         LEFT JOIN PaymentFrequencies pf ON a.PaymentFrequencyID = pf.PaymentFrequencyID
         WHERE a.UserID = ? AND a.AccountTypeID = ?
           AND a.StatusID = ?
         ORDER BY a.StartDate ASC`,
        [userId, ACCOUNT_TYPES.LOAN, STATUS.ACTIVE]
      );
    }

    return await db.queryMany(
      `SELECT a.*, u.Name, u.Surname, s.StatusName, pf.PaymentFrequencyName
       FROM Accounts a
       INNER JOIN Users u ON a.UserID = u.UserID
       INNER JOIN Status s ON a.StatusID = s.StatusID
       LEFT JOIN PaymentFrequencies pf ON a.PaymentFrequencyID = pf.PaymentFrequencyID
       WHERE a.UserID = ? AND a.AccountTypeID = ?
       ORDER BY a.StartDate DESC`,
      [userId, ACCOUNT_TYPES.LOAN]
    );
  },

  /**
   * Get all active loans
   * Used by daily tasks for interest calculations
   * @returns {Promise<Array>} Array of active loans
   */
  async getActiveLoans() {
    return await db.queryMany(
      `SELECT * FROM Accounts
       WHERE AccountTypeID = ? AND StatusID = ?`,
      [ACCOUNT_TYPES.LOAN, STATUS.ACTIVE]
    );
  },

  /**
   * Get approved loans waiting for disbursement
   * @returns {Promise<Array>} Array of approved (not yet disbursed) loans
   */
  async getApprovedLoans() {
    return await db.queryMany(
      `SELECT * FROM Accounts
       WHERE AccountTypeID = ? AND StatusID = ?`,
      [ACCOUNT_TYPES.LOAN, STATUS.APPROVED]
    );
  },

  /**
   * Get all pending loan requests
   * @returns {Promise<Array>} Array of pending loans
   */
  async getPendingLoanRequests() {
    return await db.queryMany(
      `SELECT a.*, u.Name, u.Surname, u.UserID, s.StatusName, pf.PaymentFrequencyName
       FROM Accounts a
       INNER JOIN Users u ON a.UserID = u.UserID
       INNER JOIN Status s ON a.StatusID = s.StatusID
       LEFT JOIN PaymentFrequencies pf ON a.PaymentFrequencyID = pf.PaymentFrequencyID
       WHERE a.AccountTypeID = ? AND a.StatusID = ?
       ORDER BY a.AccountID DESC`,
      [ACCOUNT_TYPES.LOAN, STATUS.PENDING]
    );
  },

  /**
   * Create a loan request
   * @param {object} loanData - Loan data
   * @returns {Promise<number>} New loan ID
   */
  async createLoanRequest(loanData) {
    const {
      userId,
      amount,
      interestRate,
      term,
      startDate,
      description,
      paymentFrequencyId
    } = loanData;

    // Server-side validation: Reject past dates (today is allowed)
    // Use string comparison to avoid timezone issues
    if (startDate < todayString()) {
      const error = new Error('Loan start date cannot be in the past');
      error.status = 400;
      throw error;
    }

    return await accountService.createAccount({
      userId,
      accountTypeId: ACCOUNT_TYPES.LOAN,
      interestRate,
      principalAmount: amount,
      term,
      startDate,
      statusId: STATUS.PENDING,
      description,
      paymentFrequencyId
    });
  },

  /**
   * Approve a loan request
   * Sets status to APPROVED. At the first midnight after the start date the
   * daily task deposits the funds to chequing and switches the loan to ACTIVE.
   * @param {number} loanId - Loan ID
   * @returns {Promise<void>}
   */
  async approveLoan(loanId) {
    const loan = await this.getPendingLoan(loanId);

    await accountService.updateAccountStatus(loanId, STATUS.APPROVED);

    // Log approval event
    maturityLogger.logLoanApproval({
      loanId,
      userId: loan.UserID,
      userName: `${loan.Name} ${loan.Surname}`,
      principal: loan.PrincipalAmount,
      rate: loan.InterestRate,
      term: loan.Term,
      startDate: loan.StartDate,
      frequency: loan.PaymentFrequencyName
    });
  },

  /**
   * Deny a loan request
   * @param {number} loanId - Loan ID
   * @returns {Promise<void>}
   */
  async denyLoan(loanId) {
    await this.getPendingLoan(loanId);
    await accountService.updateAccountStatus(loanId, STATUS.REJECTED);
  },

  /**
   * Get a loan that is still awaiting a decision
   * Prevents re-approving (re-activating) closed, paid off or rejected loans
   * @param {number} loanId - Loan ID
   * @returns {Promise<object>} Loan record
   * @throws {Error} 404 if not found, 400 if not pending
   */
  async getPendingLoan(loanId) {
    const loan = await this.getLoan(loanId);
    if (!loan) {
      const error = new Error('Loan not found');
      error.status = 404;
      throw error;
    }
    if (loan.StatusID !== STATUS.PENDING) {
      const error = new Error(`Loan #${loanId} is ${loan.StatusName}, only pending loans can be approved or denied`);
      error.status = 400;
      throw error;
    }
    return loan;
  },

  /**
   * Update loan details
   * @param {number} loanId - Loan ID
   * @param {object} loanData - Loan data to update
   * @returns {Promise<void>}
   */
  async updateLoan(loanId, loanData) {
    await accountService.updateAccount(loanId, loanData);
  },

  /**
   * Statuses a loan can be deleted in: no money has moved yet
   * (Active / Paid Off / Closed loans have disbursement and repayment history)
   */
  DELETABLE_STATUSES: [STATUS.PENDING, STATUS.REJECTED, STATUS.APPROVED],

  /**
   * Delete a loan that has not moved money yet
   * @param {number} loanId - Loan ID
   * @returns {Promise<void>}
   * @throws {Error} 404 if not found, 400 if the loan already moved money
   */
  async deleteLoan(loanId) {
    const loan = await this.getLoan(loanId);
    if (!loan) {
      const error = new Error('Loan not found');
      error.status = 404;
      throw error;
    }
    if (!this.DELETABLE_STATUSES.includes(loan.StatusID)) {
      const error = new Error(`Loan #${loanId} is ${loan.StatusName} and has money history, so it cannot be deleted. Set its status to Closed instead (Edit), or change the status first if you really need to delete it.`);
      error.status = 400;
      throw error;
    }
    await accountService.deleteAccount(loanId);
  },

  /**
   * Interest charged per payment period (simple interest on the principal)
   * @param {object} loan - Loan record
   * @returns {number|null} Amount per period, or null if the loan has no periodic payments (at maturity / unknown)
   */
  periodInterest(loan) {
    const yearly = parseFloat(loan.PrincipalAmount) * (parseFloat(loan.InterestRate) || 0) / 100;
    switch (loan.PaymentFrequencyID) {
      case PAYMENT_FREQUENCIES.BI_WEEKLY: return roundMoney(yearly / 26);
      case PAYMENT_FREQUENCIES.MONTHLY: return roundMoney(yearly / 12);
      case PAYMENT_FREQUENCIES.ANNUALLY: return roundMoney(yearly);
      default: return null;
    }
  },

  /**
   * Interest due dates of a loan over its whole term ('YYYY-MM-DD', ascending)
   * Bi-weekly: every 14 days; monthly: same day each month (clamped to month end);
   * annually: each anniversary. Never past the maturity date.
   * @param {object} loan - Loan record
   * @returns {string[]} Due dates
   */
  getInterestDueDates(loan) {
    if (!loan.StartDate) return [];
    const term = Number(loan.Term) || 0;
    const maturity = formatDate(financialService.calculateMaturityDate(loan.StartDate, term));
    const dates = [];

    if (loan.PaymentFrequencyID === PAYMENT_FREQUENCIES.BI_WEEKLY) {
      // Upper bound guards against an endless loop on an invalid start date (NaN dates never compare >)
      const maxPeriods = Math.ceil(term / 12 * 27) + 1;
      for (let k = 1; k <= maxPeriods; k++) {
        const date = formatDate(addDays(loan.StartDate, 14 * k));
        if (date > maturity) break;
        dates.push(date);
      }
    } else if (loan.PaymentFrequencyID === PAYMENT_FREQUENCIES.MONTHLY) {
      for (let k = 1; k <= term; k++) {
        dates.push(formatDate(addMonths(loan.StartDate, k)));
      }
    } else if (loan.PaymentFrequencyID === PAYMENT_FREQUENCIES.ANNUALLY) {
      for (let k = 12; k <= term; k += 12) {
        dates.push(formatDate(addMonths(loan.StartDate, k)));
      }
    }
    return dates;
  },

  /**
   * Total simple interest of a loan over its full term
   * @param {object} loan - Loan record
   * @returns {number} Total interest
   */
  totalTermInterest(loan) {
    const principal = parseFloat(loan.PrincipalAmount);
    const rate = parseFloat(loan.InterestRate) || 0;
    const term = Number(loan.Term) || 0;
    return roundMoney(principal * rate / 100 * term / 12);
  },

  /**
   * Interest accrued since the last interest charge (or start date), prorated by days
   * Charged when a loan is paid off early
   * @param {object} loan - Loan record
   * @returns {number} Accrued interest
   */
  accruedSinceLastCharge(loan) {
    const from = loan.LastInterestDate || loan.StartDate;
    const days = Math.max(0, daysBetween(from, todayString()));
    const principal = parseFloat(loan.PrincipalAmount);
    const rate = parseFloat(loan.InterestRate) || 0;
    return roundMoney(principal * rate / 100 * days / 365);
  },

  /**
   * Principal still owed on the loan (interest is paid from chequing, not into the loan)
   * @param {object} loan - Loan record
   * @param {number} balance - Loan account balance (repayments made)
   * @returns {number} Remaining principal, never negative
   */
  remainingPrincipal(loan, balance) {
    return Math.max(0, roundMoney(parseFloat(loan.PrincipalAmount) - (parseFloat(balance) || 0)));
  },

  /**
   * Check if a loan is paid off and update status
   * Daily check at midnight: paid off when repayments into the loan cover the principal.
   * Interest accrued since the last interest charge is then withdrawn from chequing
   * (covers at-maturity loans repaid early; $0 at 0% interest).
   * @param {number} loanId - Loan ID
   * @returns {Promise<boolean>} True if loan was marked as paid off
   */
  async checkLoanPayoff(loanId) {
    const loan = await this.getLoan(loanId);
    if (!loan || loan.StatusID !== STATUS.ACTIVE) {
      return false;
    }

    const balance = await accountService.getBalance(loanId);
    if (this.remainingPrincipal(loan, balance) > FINANCIAL_CONFIG.ROUNDING_TOLERANCE) {
      return false;
    }

    const interest = this.accruedSinceLastCharge(loan);
    const chequingAccountId = interest > 0 ? await accountService.getChequingAccountId(loan.UserID) : null;

    await db.transaction(async () => {
      if (interest > 0) {
        await transactionService.createSystemTransaction({
          accountId: chequingAccountId,
          transactionTypeId: TRANSACTION_TYPES.WITHDRAWAL,
          amount: interest,
          description: `Loan interest to payoff date - Loan #${loanId} (${loan.InterestRate}% APR)`
        });
      }
      await db.run(
        'UPDATE Accounts SET StatusID = ?, LastInterestDate = ? WHERE AccountID = ?',
        [STATUS.PAID_OFF, todayString(), loanId]
      );
    });
    return true;
  },

  /**
   * Calculate monthly payment for a loan
   * @param {object} loan - Loan object
   * @returns {number} Monthly payment amount
   */
  calculateLoanPayment(loan) {
    return financialService.calculatePaymentByFrequency(
      loan.PrincipalAmount,
      loan.InterestRate,
      loan.Term,
      loan.PaymentFrequencyID
    );
  },

  /**
   * Calculate accrued interest for a loan
   * @param {object} loan - Loan object
   * @param {number} days - Number of days since last accrual
   * @returns {number} Interest amount
   */
  calculateAccruedInterest(loan, days = 1) {
    return financialService.calculateAccruedInterest(
      loan.PrincipalAmount,
      loan.InterestRate,
      days
    );
  },

  /**
   * Disburse an approved loan: deposit the principal to chequing and set the loan ACTIVE
   * Called by daily tasks at midnight. A loan is due once its start date has passed
   * (StartDate before today), so a missed run (server down, clock change) catches up
   * on the next one. Status change and deposit are one DB transaction, and the
   * status flip is conditional on APPROVED, so a loan is never paid twice.
   * @param {number} loanId - Loan ID
   * @returns {Promise<boolean>} True if loan was disbursed
   */
  async disburseLoan(loanId) {
    const loan = await this.getLoan(loanId);
    if (!loan || loan.StatusID !== STATUS.APPROVED) {
      return false;
    }

    // Compare date strings (loan.StartDate is stored as 'YYYY-MM-DD')
    if (!loan.StartDate || loan.StartDate >= todayString()) {
      return false;
    }

    // Get user's chequing account (throws if missing; loan stays APPROVED and is retried next run)
    const chequingAccountId = await accountService.getChequingAccountId(loan.UserID);
    const principal = parseFloat(loan.PrincipalAmount);

    const disbursed = await db.transaction(async () => {
      const { changes } = await db.run(
        'UPDATE Accounts SET StatusID = ? WHERE AccountID = ? AND StatusID = ?',
        [STATUS.ACTIVE, loanId, STATUS.APPROVED]
      );
      if (changes !== 1) {
        return false; // already disbursed by another run
      }

      // Deposit loan principal to chequing account
      await transactionService.createSystemTransaction({
        accountId: chequingAccountId,
        transactionTypeId: TRANSACTION_TYPES.DEPOSIT,
        amount: principal,
        description: `Loan disbursement - Loan #${loanId} ($${principal.toFixed(2)} at ${loan.InterestRate}% APR)`
      });
      return true;
    });

    if (!disbursed) {
      return false;
    }

    // Log disbursement event
    maturityLogger.logLoanDisbursement({
      loanId,
      userId: loan.UserID,
      userName: `${loan.Name} ${loan.Surname}`,
      principal: loan.PrincipalAmount,
      chequingAccountId: chequingAccountId
    });

    return true;
  },

  /**
   * Process loan interest based on payment frequency
   * Withdraws interest from chequing for every due date after LastInterestDate
   * (or StartDate) up to today, so missed daily runs are caught up and a due date
   * is never charged twice. At-maturity loans are charged in checkLoanMaturity().
   * At 0% interest no transaction is created, only LastInterestDate advances.
   * @param {number} loanId - Loan ID
   * @returns {Promise<number[]|null>} Created transaction IDs, or null if nothing was charged
   */
  async processLoanInterest(loanId) {
    const loan = await this.getLoan(loanId);
    if (!loan || loan.StatusID !== STATUS.ACTIVE) {
      return null;
    }

    const perPeriod = this.periodInterest(loan);
    if (perPeriod === null) {
      return null; // at maturity or no payment frequency
    }

    const today = todayString();
    const from = loan.LastInterestDate || loan.StartDate;
    const dueDates = this.getInterestDueDates(loan).filter(date => date > from && date <= today);
    if (dueDates.length === 0) {
      return null;
    }

    const label = PAYMENT_FREQUENCY_LABELS[loan.PaymentFrequencyID];
    const chequingAccountId = perPeriod > 0 ? await accountService.getChequingAccountId(loan.UserID) : null;
    const transactionIds = [];

    await db.transaction(async () => {
      if (perPeriod > 0) {
        for (const dueDate of dueDates) {
          transactionIds.push(await transactionService.createSystemTransaction({
            accountId: chequingAccountId,
            transactionTypeId: TRANSACTION_TYPES.WITHDRAWAL,
            amount: perPeriod,
            description: `${label} loan interest payment due ${dueDate} - Loan #${loanId} (${loan.InterestRate}% APR)`
          }));
        }
      }
      await db.run(
        'UPDATE Accounts SET LastInterestDate = ? WHERE AccountID = ?',
        [dueDates[dueDates.length - 1], loanId]
      );
    });

    return transactionIds.length > 0 ? transactionIds : null;
  },

  /**
   * Check loan maturity and process accordingly
   * Withdraws from chequing the remaining principal plus any interest not yet charged
   * (all interest for at-maturity loans; the final partial period for periodic loans),
   * then closes the loan.
   * @param {number} loanId - Loan ID
   * @returns {Promise<boolean>} True if loan has matured and was processed
   */
  async checkLoanMaturity(loanId) {
    const loan = await this.getLoan(loanId);
    if (!loan || loan.StatusID !== STATUS.ACTIVE) {
      return false;
    }

    // Check if loan has reached maturity date
    const hasMatured = financialService.hasReachedMaturity(
      loan.StartDate,
      loan.Term
    );

    if (!hasMatured) {
      return false;
    }

    // Remaining principal owed on the loan (repayments are deposits into the loan account)
    const currentBalance = await accountService.getBalance(loanId);
    const principal = parseFloat(loan.PrincipalAmount);
    const remainingBalance = this.remainingPrincipal(loan, currentBalance);

    // Interest not yet charged by periodic payments (processLoanInterest runs before this)
    const perPeriod = this.periodInterest(loan) || 0;
    const chargedInterest = roundMoney(this.getInterestDueDates(loan).length * perPeriod);
    const unpaidInterest = Math.max(0, roundMoney(this.totalTermInterest(loan) - chargedInterest));
    const interestDue = unpaidInterest > FINANCIAL_CONFIG.ROUNDING_TOLERANCE ? unpaidInterest : 0;

    // Log maturity event
    maturityLogger.logLoanMaturity({
      loanId,
      userId: loan.UserID,
      userName: `${loan.Name} ${loan.Surname}`,
      principal,
      balancePaid: currentBalance,
      remaining: remainingBalance
    });

    const needsChequing = remainingBalance > 0 || interestDue > 0;
    const chequingAccountId = needsChequing ? await accountService.getChequingAccountId(loan.UserID) : null;

    // Perform final withdrawals and status update atomically
    await db.transaction(async () => {
      if (interestDue > 0) {
        await transactionService.createSystemTransaction({
          accountId: chequingAccountId,
          transactionTypeId: TRANSACTION_TYPES.WITHDRAWAL,
          amount: interestDue,
          description: `Loan maturity - Interest for Loan #${loanId} (${loan.InterestRate}% APR)`
        });
      }

      if (remainingBalance > 0) {
        await transactionService.createSystemTransaction({
          accountId: chequingAccountId,
          transactionTypeId: TRANSACTION_TYPES.WITHDRAWAL,
          amount: remainingBalance,
          description: `Loan maturity - Final payment for Loan #${loanId} (Remaining: $${remainingBalance.toFixed(2)})`
        });
      }

      // Update loan status to CLOSED (consistent with GIC maturity handling)
      await db.run(
        'UPDATE Accounts SET StatusID = ?, LastInterestDate = ? WHERE AccountID = ?',
        [STATUS.CLOSED, todayString(), loanId]
      );
    });

    // Log closure event
    maturityLogger.logLoanClosure({
      loanId,
      userId: loan.UserID,
      finalPayment: roundMoney(remainingBalance + interestDue)
    });

    return true;
  },

  /**
   * Get loans maturing within specified days
   * @param {number} days - Number of days to look ahead (default: 30)
   * @returns {Promise<Array>} Array of loans maturing soon
   */
  async getMaturingLoans(days = 30) {
    const loans = await db.queryMany(
      `SELECT a.*, u.Name, u.Surname, u.UserID
       FROM Accounts a
       INNER JOIN Users u ON a.UserID = u.UserID
       WHERE a.AccountTypeID = ? AND a.StatusID = ?`,
      [ACCOUNT_TYPES.LOAN, STATUS.ACTIVE]
    );
    const maturingLoans = [];

    for (const loan of loans) {
      const maturityDate = financialService.calculateMaturityDate(loan.StartDate, loan.Term);
      const daysUntilMaturity = daysUntil(maturityDate);

      if (daysUntilMaturity >= 0 && daysUntilMaturity <= days) {
        maturingLoans.push({
          ...loan,
          maturityDate,
          daysUntilMaturity
        });
      }
    }

    return maturingLoans;
  }
};

module.exports = loanService;

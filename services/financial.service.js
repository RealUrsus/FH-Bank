/**
 * Financial calculation service
 * Handles interest calculations, maturity dates, payment schedules, etc.
 */

const { FINANCIAL_CONFIG } = require('./constants');
const { parseLocalDate, startOfDay, addDays, addMonths } = require('../utils/dates');

const financialService = {
  /**
   * Calculate simple interest for a given period
   * @param {number} principal - Principal amount
   * @param {number} annualRate - Annual interest rate (as percentage, e.g., 5 for 5%)
   * @param {number} days - Number of days
   * @returns {number} Interest amount
   */
  calculateSimpleInterest(principal, annualRate, days) {
    const dailyRate = annualRate / 100 / 365;
    return principal * dailyRate * days;
  },

  /**
   * Calculate compound interest
   * @param {number} principal - Principal amount
   * @param {number} annualRate - Annual interest rate (as percentage)
   * @param {number} compoundingPeriods - Number of times interest compounds per year
   * @param {number} years - Number of years
   * @returns {number} Total amount with compound interest
   */
  calculateCompoundInterest(principal, annualRate, compoundingPeriods, years) {
    const rate = annualRate / 100;
    const amount = principal * Math.pow(
      (1 + rate / compoundingPeriods),
      compoundingPeriods * years
    );
    return amount - principal; // Return only the interest portion
  },

  /**
   * Calculate the number of days between two dates
   * @param {Date|string} startDate - Start date
   * @param {Date|string} endDate - End date
   * @returns {number} Number of days
   */
  calculateDaysBetween(startDate, endDate) {
    const start = parseLocalDate(startDate);
    const end = parseLocalDate(endDate);
    const diffTime = Math.abs(end - start);
    return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
  },

  /**
   * Calculate maturity date based on start date and term
   * @param {Date|string} startDate - Start date
   * @param {number} termMonths - Term in months
   * @returns {Date} Maturity date
   */
  calculateMaturityDate(startDate, termMonths) {
    // Clamped to month end: Aug 31 + 6 months = Feb 28, not Mar 3
    return addMonths(startDate, Number(termMonths) || 0);
  },

  /**
   * Check if an account has reached maturity
   * @param {Date|string} startDate - Start date
   * @param {number} termMonths - Term in months
   * @returns {boolean} True if matured
   */
  hasReachedMaturity(startDate, termMonths) {
    const maturityDate = this.calculateMaturityDate(startDate, termMonths);

    // Date-only comparison, regardless of time of day
    return startOfDay(new Date()) >= startOfDay(maturityDate);
  },

  /**
   * Calculate monthly payment for a loan (amortization)
   * @param {number} principal - Loan principal
   * @param {number} annualRate - Annual interest rate (as percentage)
   * @param {number} termMonths - Term in months
   * @returns {number} Monthly payment amount
   */
  calculateMonthlyPayment(principal, annualRate, termMonths) {
    const monthlyRate = annualRate / 100 / 12;

    if (monthlyRate === 0) {
      return principal / termMonths;
    }

    const payment = principal * (
      monthlyRate * Math.pow(1 + monthlyRate, termMonths)
    ) / (
      Math.pow(1 + monthlyRate, termMonths) - 1
    );

    return payment;
  },

  /**
   * Calculate payment amount based on payment frequency
   * @param {number} principal - Loan principal
   * @param {number} annualRate - Annual interest rate (as percentage)
   * @param {number} termMonths - Term in months
   * @param {number} paymentFrequencyId - Payment frequency ID (0=Bi-weekly, 1=Monthly, 2=Annually, 3=At Maturity)
   * @returns {number} Payment amount
   */
  calculatePaymentByFrequency(principal, annualRate, termMonths, paymentFrequencyId) {
    const monthlyPayment = this.calculateMonthlyPayment(principal, annualRate, termMonths);
    const { PAYMENT_FREQUENCIES } = require('./constants');

    switch (paymentFrequencyId) {
      case PAYMENT_FREQUENCIES.BI_WEEKLY:
        return monthlyPayment * 12 / 26; // 26 biweekly periods per year
      case PAYMENT_FREQUENCIES.MONTHLY:
        return monthlyPayment;
      case PAYMENT_FREQUENCIES.ANNUALLY:
        return monthlyPayment * 12; // Annual payment
      case PAYMENT_FREQUENCIES.AT_MATURITY:
        // For at maturity, return total amount due (principal + total interest)
        return principal + this.calculateTotalLoanInterest(principal, annualRate, termMonths);
      default:
        return monthlyPayment;
    }
  },

  /**
   * Calculate accrued interest since last calculation
   * Used for daily interest accrual on loans and GICs
   * @param {number} currentBalance - Current balance
   * @param {number} annualRate - Annual interest rate (as percentage)
   * @param {number} daysSinceLastAccrual - Days since last interest accrual
   * @returns {number} Interest amount
   */
  calculateAccruedInterest(currentBalance, annualRate, daysSinceLastAccrual = 1) {
    return this.calculateSimpleInterest(currentBalance, annualRate, daysSinceLastAccrual);
  },

  /**
   * Calculate accrued interest from start date to yesterday
   * Used for displaying current accrued interest on loans
   * @param {number} principal - Principal amount
   * @param {number} interestRate - Annual interest rate (as percentage)
   * @param {Date|string} startDate - Start date of the loan/GIC
   * @returns {number} Accrued interest amount
   */
  calculateAccruedInterestToYesterday(principal, interestRate, startDate) {
    const start = parseLocalDate(startDate);
    const yesterday = addDays(new Date(), -1);
    const daysElapsed = Math.max(0, Math.floor((yesterday - start) / (1000 * 60 * 60 * 24)));
    const monthsElapsed = daysElapsed / FINANCIAL_CONFIG.AVG_DAYS_PER_MONTH;
    return (principal * interestRate * (monthsElapsed / 12)) / 100;
  },

  /**
   * Calculate total interest over the life of a loan
   * @param {number} principal - Loan principal
   * @param {number} annualRate - Annual interest rate (as percentage)
   * @param {number} termMonths - Term in months
   * @returns {number} Total interest paid
   */
  calculateTotalLoanInterest(principal, annualRate, termMonths) {
    const monthlyPayment = this.calculateMonthlyPayment(principal, annualRate, termMonths);
    return (monthlyPayment * termMonths) - principal;
  },

  /**
   * Calculate GIC maturity value (with compound interest)
   * @param {number} principal - Initial investment
   * @param {number} annualRate - Annual interest rate (as percentage)
   * @param {number} termMonths - Term in months
   * @returns {number} Maturity value
   */
  calculateGICMaturityValue(principal, annualRate, termMonths) {
    const years = termMonths / 12;
    const compoundingPeriods = 12; // Monthly compounding
    return principal + this.calculateCompoundInterest(principal, annualRate, compoundingPeriods, years);
  }
};

module.exports = financialService;

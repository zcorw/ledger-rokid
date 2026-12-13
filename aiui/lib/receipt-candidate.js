// Pure boundary adapter only: no network, storage, camera, or accounting writes.
const requiredKeys = ['amount', 'expenseDate', 'currencyCode', 'merchant', 'warnings'];
const optionalKeys = ['category', 'accountId', 'accountName'];
const allowedKeys = new Set([...requiredKeys, ...optionalKeys]);
const limits = { amount: 32, expenseDate: 32, currencyCode: 16, merchant: 150 };
const optionalLimits = { category: 32, accountId: 36, accountName: 200 };
const validCategories = new Set(['food', 'groceries', 'transport', 'housing', 'utilities', 'shopping', 'health', 'entertainment', 'education', 'travel', 'other']);
const uuid = value => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const failure = code => ({ ok: false, code });
const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value)
  && value.slice(0, 4) !== '0000'
  && Number.isFinite(Date.parse(value + 'T00:00:00Z'))
  && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;

// Accept only the decoded Flow Ledger ReceiptCandidate response, not provider output.
// Optional autofill fields (category, accountId, accountName) default to '' when omitted/null.
export function adaptReceiptResponse(status, body) {
  if (status !== 200) {
    if (status === 401 || status === 403) return failure('AUTH_REQUIRED');
    if (status === 429) return failure('RATE_LIMITED');
    if (status === 504) return failure('TIMEOUT');
    return failure('RECOGNITION_FAILED');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(body))
    || requiredKeys.some(key => !Object.hasOwn(body, key))
    || Object.keys(body).some(key => !allowedKeys.has(key))) return failure('INVALID_RESULT');
  for (const [key, max] of Object.entries(limits)) {
    if (typeof body[key] !== 'string' || body[key].length > max) return failure('INVALID_RESULT');
  }
  const optional = { category: '', accountId: '', accountName: '' };
  for (const [key, max] of Object.entries(optionalLimits)) {
    if (!Object.hasOwn(body, key) || body[key] === null || body[key] === undefined) continue;
    if (typeof body[key] !== 'string' || body[key].length > max) return failure('INVALID_RESULT');
    optional[key] = body[key].trim();
  }
  if (optional.accountId && !uuid(optional.accountId)) return failure('INVALID_RESULT');
  // The backend adds up to four warnings to the provider's six warnings plus autofill notices.
  if (!Array.isArray(body.warnings) || body.warnings.length > 12
    || body.warnings.some(note => typeof note !== 'string' || note.length > 200)) return failure('INVALID_RESULT');
  const category = validCategories.has(optional.category) ? optional.category : '';
  const values = {
    amount: '', expenseDate: '', currencyCode: '', merchant: body.merchant.trim(),
    category, accountId: optional.accountId, accountName: optional.accountName, note: '',
  };
  const missingFields = [];
  if (/^\d{1,14}(\.\d{1,6})?$/.test(body.amount) && /[1-9]/.test(body.amount)) values.amount = body.amount;
  else missingFields.push('amount');
  if (validDate(body.expenseDate)) values.expenseDate = body.expenseDate;
  else missingFields.push('expenseDate');
  if (/^[A-Z]{3}$/.test(body.currencyCode)) values.currencyCode = body.currencyCode;
  else missingFields.push('currencyCode');
  if (!values.category) missingFields.push('category');
  return { ok: true, values, missingFields, warnings: [...body.warnings], requiresConfirmation: true };
}

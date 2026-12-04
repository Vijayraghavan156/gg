'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MIN_LENGTH = 12;
const MAX_LENGTH = 128;

const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password12', 'password123', 'password1234', 'password12345', 'password123456',
  'passw0rd', 'p@ssword', 'p@ssw0rd', 'p@ssword123', 'qwerty', 'qwerty123', 'qwerty1234', 'qwerty12345',
  'qwertyuiop', 'letmein', 'letmein123', 'welcome', 'welcome1', 'welcome123', 'welcome2024', 'welcome2025',
  'welcome2026', 'admin', 'admin123', 'admin1234', 'admin12345', 'administrator', 'root', 'toor', 'changeme',
  'changeme123', 'default', 'test', 'testing', 'test1234', 'test12345', 'testpassword', 'iloveyou', 'monkey',
  'dragon', 'football', 'baseball', 'basketball', 'sunshine', 'princess', 'master', 'shadow', 'superman',
  'batman', 'trustno1', 'abc123', 'abcd1234', 'abcdef123', 'abcdefg', 'abcdefgh', '123456', '1234567',
  '12345678', '123456789', '1234567890', '123456789012', '00000000', '11111111', '987654321', '0987654321',
  'qwerty123456', 'asdfghjkl', 'zxcvbnm', '1q2w3e4r', '1q2w3e4r5t', '1qaz2wsx', 'zaq12wsx', 'qazwsxedc',
  'access', 'account', 'banking', 'company', 'compliance', 'compliancesphere', 'confidential', 'consultant',
  'database', 'demo', 'enterprise', 'finance', 'freedom', 'harbour', 'harbourbank', 'hello', 'hello123',
  'information', 'internal', 'login', 'manager', 'matrix', 'network', 'office', 'orange', 'portal',
  'privacy', 'private', 'purple', 'random', 'report', 'review', 'sample', 'secret', 'secret123', 'secure',
  'secure123', 'security', 'security123', 'server', 'service', 'simple', 'spring', 'summer', 'winter',
  'autumn', 'supplier', 'system', 'temp', 'temporary', 'thirdparty', 'token', 'vendor', 'workspace',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february',
  'march', 'april', 'august', 'september', 'october', 'november', 'december', 'london', 'mumbai', 'delhi',
  'bengaluru', 'bangalore', 'chennai', 'singapore', 'newyork', 'dubai', 'india', 'united', 'kingdom',
  'starwars', 'pokemon', 'minecraft', 'charlie', 'michael', 'jessica', 'ashley', 'joshua', 'daniel',
  'matthew', 'anthony', 'nicole', 'thomas', 'robert', 'william', 'david', 'james', 'sarah', 'emily',
  'correcthorsebatterystaple', 'hunter2', 'tr0ub4dor', 'mysecretpassword', 'thisismypassword',
  'butterfly', 'butterflies', 'elephant', 'elephants', 'sunflower', 'sunflowers', 'chocolate', 'mountain',
  'mountains', 'rainbow', 'rainbows', 'computer', 'computers', 'internet', 'telephone', 'wonderful',
  'beautiful', 'happiness', 'adventure', 'discovery', 'university', 'hospital', 'tomorrow', 'yesterday',
  'christmas', 'halloween', 'birthday', 'valentine', 'diamond', 'diamonds', 'emerald', 'sapphire',
  'treasure', 'champion', 'universe', 'keyboard', 'calendar', 'schedule', 'umbrella', 'kangaroo',
  'dolphin', 'dolphins', 'penguin', 'penguins', 'squirrel', 'hedgehog', 'cheetah', 'panther', 'phoenix',
  'unicorn', 'mermaid', 'wizard', 'warrior', 'guardian', 'horizon', 'journey', 'mystery', 'harmony',
  'melody', 'symphony', 'whisper', 'thunder', 'lightning', 'blizzard', 'volcano', 'glacier', 'waterfall',
  'forest', 'meadow', 'garden', 'orchard', 'blossom', 'lavender', 'jasmine', 'cinnamon', 'vanilla',
  'caramel', 'espresso', 'blueberry', 'strawberry', 'raspberry', 'pineapple', 'watermelon', 'avocado',
  'caterpillar', 'dragonfly', 'firefly', 'ladybug', 'snowflake', 'starlight', 'moonlight', 'sunlight',
  'daylight', 'twilight', 'midnight', 'evergreen', 'wildflower', 'passphrase', 'umbrella', 'chocolate',
]);

const WORDS_FILE = path.join(__dirname, '..', 'data', 'password-words.txt.gz');

const DICTIONARY_WORDS = new Set(zlib.gunzipSync(fs.readFileSync(WORDS_FILE)).toString('utf8').split('\n').filter(Boolean));
function loadSystemDictionary() {
  return DICTIONARY_WORDS;
}

function normaliseWord(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function deLeet(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/@/g, 'a')
    .replace(/\$/g, 's')
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/[^a-z]/g, '');
}

function isSingleWordPlusDigits(password) {
  const s = String(password || '').trim();
  return /^(?:[0-9]{0,4}[A-Z]?[a-z]{4,}[0-9]{1,6}[!?.]?|[0-9]{1,6}[A-Z]?[a-z]{4,}[!?.]?|[A-Z]{4,}[0-9]{1,6}[!?.]?)$/.test(s);
}

function isCommonOrBreached(password) {
  const lower = String(password || '').trim().toLowerCase();
  if (!lower) return true;
  if (COMMON_PASSWORDS.has(lower)) return true;
  const compact = normaliseWord(lower);
  if (COMMON_PASSWORDS.has(compact)) return true;
  const stripped = compact.replace(/^\d+|\d+$/g, '');
  if (stripped.length >= 4) {
    if (COMMON_PASSWORDS.has(stripped)) return true;
    const dict = loadSystemDictionary();
    if (dict.has(stripped)) return true;
    if (stripped.endsWith('s') && stripped.length >= 5 && (COMMON_PASSWORDS.has(stripped.slice(0, -1)) || dict.has(stripped.slice(0, -1)))) return true;
    if (stripped.endsWith('es') && stripped.length >= 6 && (COMMON_PASSWORDS.has(stripped.slice(0, -2)) || dict.has(stripped.slice(0, -2)))) return true;
    if (stripped.endsWith('ies') && stripped.length >= 6) {
      const yForm = `${stripped.slice(0, -3)}y`;
      if (COMMON_PASSWORDS.has(yForm) || dict.has(yForm)) return true;
    }
  }
  const unleet = deLeet(lower.replace(/^\d+|\d+$/g, ''));
  if (unleet.length >= 5 && (COMMON_PASSWORDS.has(unleet) || loadSystemDictionary().has(unleet))) return true;
  return false;
}

function validatePassword(password, { email = '', name = '' } = {}) {
  const pw = typeof password === 'string' ? password : '';
  if (pw.length < MIN_LENGTH) {
    return `Password must be at least ${MIN_LENGTH} characters.`;
  }
  if (pw.length > MAX_LENGTH) {
    return `Password must be ${MAX_LENGTH} characters or fewer.`;
  }
  if (/^\d+$/.test(pw.replace(/\s+/g, ''))) {
    return 'Password cannot be only numbers. Include letters as well.';
  }
  if (/^(.)\1+$/.test(pw)) {
    return 'Password cannot repeat a single character.';
  }
  if (/^(0123456789|1234567890|abcdefghij|qwertyuiop)/i.test(pw.replace(/[^a-z0-9]/gi, ''))) {
    return 'Password is too predictable. Choose a less common passphrase.';
  }
  if (isCommonOrBreached(pw)) {
    return 'This password is too common or based on a dictionary word. Choose a longer, less predictable password.';
  }
  if (isSingleWordPlusDigits(pw)) {
    return 'A single word with numbers is too easy to guess. Use a passphrase of several unrelated words or a stronger mix of characters.';
  }
  const classes = [/[a-z]/.test(pw), /[A-Z]/.test(pw), /\d/.test(pw), /[^A-Za-z0-9]/.test(pw)].filter(Boolean).length;
  if (classes < 2) {
    return 'Use at least two types of characters (for example letters and numbers, or a multi-word passphrase with spaces or punctuation).';
  }
  const lowerPw = pw.toLowerCase();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (cleanEmail) {
    const local = cleanEmail.split('@')[0];
    if (lowerPw.includes(cleanEmail) || (local.length >= 4 && lowerPw.includes(local))) {
      return 'Password must not contain your email address.';
    }
  }
  const cleanName = String(name || '').trim().toLowerCase();
  if (cleanName && cleanName.length >= 4 && lowerPw === cleanName) {
    return 'Password must not be the same as your name.';
  }
  return null;
}

module.exports = { MIN_LENGTH, MAX_LENGTH, COMMON_PASSWORDS, isCommonOrBreached, isSingleWordPlusDigits, validatePassword };

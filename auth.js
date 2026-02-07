/**
 * auth.js — User allowlist + admin checks
 */

function parseUserList(envValue) {
  if (!envValue || !envValue.trim()) return new Set();
  return new Set(
    envValue
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
  );
}

const allowedSet = parseUserList(process.env.ALLOWED_USERS);
const adminSet = parseUserList(process.env.ADMIN_USERS);

function isAllowed(userId) {
  const id = String(userId);
  if (adminSet.has(id)) return true;
  if (allowedSet.size === 0) return true; // open mode
  return allowedSet.has(id);
}

function isAdmin(userId) {
  return adminSet.has(String(userId));
}

module.exports = { parseUserList, isAllowed, isAdmin };

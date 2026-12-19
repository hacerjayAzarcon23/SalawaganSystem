'use strict';

function supabaseHeaders(key, additionalHeaders = {}) {
  return {
    apikey: key,
    ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }),
    ...additionalHeaders,
  };
}

module.exports = { supabaseHeaders };

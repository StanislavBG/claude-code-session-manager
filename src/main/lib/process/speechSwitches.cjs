'use strict';

/**
 * Chromium switches needed for the Web Speech API to have voices on a platform.
 * Linux Chromium only exposes speech-dispatcher voices behind `enable-speech-dispatcher`.
 * @param {NodeJS.Platform | string} platform
 * @returns {string[]}
 */
function speechSwitches(platform) {
  return platform === 'linux' ? ['enable-speech-dispatcher'] : [];
}

module.exports = { speechSwitches };

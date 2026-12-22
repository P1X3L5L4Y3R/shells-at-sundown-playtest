(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./license-client.js'));
  else root.ThrylReleaseConfig = factory(root.ThrylLicense);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (licenseClient) {
  'use strict';

  function assigned(value) {
    return typeof value === 'string' && value.trim().length > 0 &&
      !/[<>]|ASSIGNED_|NEW_GAME_|PLACEHOLDER|REPLACE_ME/i.test(value);
  }

  function validate(config, endless = false) {
    const errors = [], missingInputs = [];
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return { valid: false, canStart: false, errors: ['Production configuration must be an object.'], missingInputs };
    }
    function hasCredentials(value) {
      if (!value || typeof value !== 'object') return false;
      return Object.entries(value).some(([key, item]) =>
        /^(token|usertoken|authorization|password|secret|client_secret|private_key|service_account|credentials)$/i.test(key) || hasCredentials(item));
    }
    if (hasCredentials(config)) errors.push('Public configuration must contain no authentication credentials.');
    if (config.buildChannel !== 'production') errors.push('buildChannel must be production.');
    if (config.releaseProfile !== (endless ? 'endless-publisher' : 'publisher-production') ||
        (endless ? config.edition !== 'thryl-endless' : config.edition !== undefined)) {
      errors.push('The production profile must match the player edition.');
    }
    if (!assigned(config.slug) || !assigned(config.name)) errors.push('Game slug and name are required.');
    if (!Array.isArray(config.modeSupport) || config.modeSupport.length !== 1 || config.modeSupport[0] !== 'single') {
      errors.push('Only single player mode is supported.');
    }
    if (!['portrait', 'landscape'].includes(config.orientation)) missingInputs.push('Approved game orientation.');
    try {
      const endpoint = new URL(config.backend && config.backend.apiBaseUrl);
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw new Error();
    } catch {
      errors.push('An HTTPS backend API URL is required.');
    }
    const integration = config.integration || {};
    if (integration.mode !== 'live' || integration.allowNetwork !== true ||
        integration.scorePolicy !== (endless ? 'approved-points-total' : 'approved-playtime-total') || integration.allowGameIdFallback !== false) {
      errors.push(endless ? 'Production requires live network access, cumulative combat points and a separate analytics game ID.' :
        'Production requires live network access, cumulative minutes and a separate analytics game ID.');
    }
    const board = config.leaderboard || {};
    if (board.enabled !== true || board.metric !== (endless ? 'combat_points_total' : 'playtime_minutes') ||
        (endless && board.aggregation !== 'cumulative') ||
        board.scoreSubmitPath !== '/in-game-score/points' || board.topScorersPath !== '/in-game-score/top-scorers') {
      errors.push(endless ? 'The total combat points leaderboard requires cumulative scoring and the supported endpoints.' :
        'The production minutes leaderboard endpoints must be enabled.');
    }
    const license = config.licenseControl || {};
    if (license.enabled !== true || license.development !== false) errors.push('Production publisher availability must be enabled with development false.');
    for (const key of ['buildId', 'publisherId']) {
      if (!assigned(license[key])) missingInputs.push('Assigned publisher availability ' + key + '.');
      else if (!licenseClient.validId(license[key])) errors.push('Invalid publisher availability ' + key + '.');
    }
    if (!assigned(license.endpointUrl)) missingInputs.push('Assigned publisher availability Web App /exec URL.');
    else {
      try {
        licenseClient.endpointUrl(license.endpointUrl);
      } catch {
        errors.push('Publisher availability requires an HTTPS Web App /exec URL.');
      }
    }
    try { licenseClient.compareVersions(license.gameVersion, license.gameVersion); }
    catch { errors.push('A semantic game version is required.'); }
    if ('rewardPreview' in config || 'developmentEndpointUrl' in license) errors.push('Production configuration contains development features.');
    if (endless && (license.buildId !== 'SHELLS_AT_SUNDOWN_001' || license.publisherId !== 'THRYL'))
      errors.push('Endless requires the Shells at Sundown license row.');
    const ads = config.rewardedAds || {}, units = ads.adUnitIds || {};
    if (ads.enabled !== true) errors.push('Rewarded ads must be enabled in production configuration.');
    for (const platform of ['android', 'ios']) {
      if (!assigned(units[platform])) missingInputs.push('Assigned ' + platform + ' rewarded ad unit ID.');
      else if (!/^ca-app-pub-\d+\/\d+$/.test(units[platform])) errors.push('Invalid ' + platform + ' rewarded ad unit ID.');
    }
    const startupInputsAssigned = missingInputs.length === 0;
    if (ads.effectApproved !== true || !Array.isArray(ads.approvedBoosterNames) || !ads.approvedBoosterNames.length) {
      missingInputs.push('THRYL approval for destination reward placement names and effects.');
    } else if (ads.approvedBoosterNames.some(name => !assigned(name) || !licenseClient.validId(name))) {
      errors.push('Invalid approved reward placement names.');
    } else if (endless && (['health_recovery', 'free_upgrade', 'player_revive'].some(name => !ads.approvedBoosterNames.includes(name)) ||
        ['health_recovery', 'free_upgrade'].some(name => !assigned(ads.analyticsNames?.[name]) ||
          !licenseClient.validId(ads.analyticsNames[name])))) {
      missingInputs.push('Approved Endless ad placements and analytics names.');
    } else if (!endless && !ads.approvedBoosterNames.includes('patch_up')) {
      missingInputs.push('THRYL approval for the patch_up destination health reward.');
    }
    return { valid: errors.length === 0 && missingInputs.length === 0,
      canStart: errors.length === 0 && startupInputsAssigned, errors, missingInputs };
  }

  return { validate };
});

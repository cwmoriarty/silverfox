/**
 * Silverfox Per-Extension Compatibility Recipe Registry
 * Provides surgical manifest patches and permission overrides keyed by 32-character
 * Chrome Web Store extension ID for extensions with known platform-specific quirks.
 */

(function (global) {
  'use strict';

  const RECIPES = {
    // Bitwarden Password Manager: pair webRequestAuthProvider with webRequestBlocking for Firefox onAuthRequired
    'nngceckbapebfimnlniiiahkandclblb': {
      name: 'Bitwarden Password Manager',
      addPermissions: ['webRequestBlocking'],
      notes: 'Added webRequestBlocking for Firefox proxy/HTTP authentication handling.'
    },
    // Dashlane Password Manager
    'fdjamakpfbbddfjaooikfcpapjohcfmg': {
      name: 'Dashlane',
      addPermissions: ['webRequestBlocking'],
      notes: 'Added webRequestBlocking for Firefox HTTP authentication handling.'
    },
    // Proton VPN
    'jplgfhpmjnbigmhklmmbgecoobifkmpa': {
      name: 'Proton VPN',
      addPermissions: ['webRequestBlocking'],
      notes: 'Added webRequestBlocking so proxy authentication challenges resolve in Firefox.'
    },
    // Windscribe VPN
    'hnmpcagpplmpfojmgmnngilcnanddjhb': {
      name: 'Windscribe VPN',
      addPermissions: ['webRequestBlocking'],
      notes: 'Added webRequestBlocking for proxy credential challenges in Firefox.'
    },
    // Google Office Editing for Docs, Sheets & Slides
    'gbkeegbaiigmenfmjfclcdgdpimamgkj': {
      name: 'Office Editing for Docs, Sheets & Slides',
      stripPermissions: ['fileSystem', 'fileSystem.write', 'metricsPrivate'],
      notes: 'Stripped legacy ChromeOS fileSystem and internal telemetry permissions.'
    }
  };

  /**
   * Looks up a compatibility recipe by 32-character Chrome extension ID.
   */
  function getRecipe(extensionId) {
    if (!extensionId || typeof extensionId !== 'string') return null;
    return RECIPES[extensionId.toLowerCase()] || null;
  }

  /**
   * Applies recipe-defined permission additions/removals and manifest field patches in place.
   */
  function applyManifestRecipe(translatedManifest, extensionId) {
    const recipe = getRecipe(extensionId);
    if (!recipe || !translatedManifest || typeof translatedManifest !== 'object') {
      return null;
    }

    if (Array.isArray(recipe.stripPermissions) && Array.isArray(translatedManifest.permissions)) {
      const strip = new Set(recipe.stripPermissions);
      translatedManifest.permissions = translatedManifest.permissions.filter(p => !strip.has(p));
    }

    if (Array.isArray(recipe.addPermissions) && recipe.addPermissions.length > 0) {
      translatedManifest.permissions = Array.isArray(translatedManifest.permissions)
        ? translatedManifest.permissions
        : [];
      for (const perm of recipe.addPermissions) {
        if (!translatedManifest.permissions.includes(perm)) {
          translatedManifest.permissions.push(perm);
        }
      }
    }

    if (recipe.manifestPatch && typeof recipe.manifestPatch === 'object') {
      Object.assign(translatedManifest, recipe.manifestPatch);
    }

    return recipe;
  }

  const ExtensionRecipes = {
    RECIPES,
    getRecipe,
    applyManifestRecipe
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = ExtensionRecipes;
  } else {
    global.ExtensionRecipes = ExtensionRecipes;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);

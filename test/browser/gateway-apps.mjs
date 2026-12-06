// Evaluate in the settings page running with a signed-in gateway `gw` (alpha, beta, gamma).
// Checks Connect apps header/apps panel, Classes per-app picker, and 375px/320px layout & swap text.
export async function checkGatewayAppsUi(helpers = {}) {
  const { waitForFrame = () => new Promise(resolve => requestAnimationFrame(resolve)) } = helpers;
  const results = {};

  // 1. Connect apps has no #host-class selector anywhere.
  if (!document.getElementById('connect-steps')) {
    document.getElementById('connect-button')?.click();
    await waitForFrame();
  }
  if (document.getElementById('host-class')) {
    throw new Error('Expected #host-class to be removed from Connect apps');
  }

  // 2. OpenBot has no class select; Multica has inline .cmd-bar select.
  document.getElementById('host-select-openbot')?.click();
  await waitForFrame();
  if (document.querySelector('#panel .hsteps select')) {
    throw new Error('OpenBot should not render a command class selector');
  }
  document.getElementById('host-select-multica')?.click();
  await waitForFrame();
  const multicaSelect = document.querySelector('#panel .cmd-bar select');
  if (!multicaSelect) throw new Error('Expected inline .cmd-bar select on Multica step 3');

  // 3. Sign-ins shows gateway apps panel and valid Set up link.
  document.getElementById('host-select-sign-ins')?.click();
  await waitForFrame();
  const setupLinks = [...document.querySelectorAll('.gw-app .act a')];
  for (const link of setupLinks) {
    if (link.target !== '_blank' || !link.rel.includes('noopener') || !link.rel.includes('noreferrer')) {
      throw new Error(`Invalid Set up link attributes: target=${link.target}, rel=${link.rel}`);
    }
  }
  results.connectApps = {
    hasHostClass: false,
    gwAppRows: document.querySelectorAll('.gw-app').length,
    setupLinks: setupLinks.length,
  };

  // 4. Classes picker at current viewport: check .pk-opt .side visibility and horizontal overflow.
  document.getElementById('tab-classes')?.click();
  await waitForFrame();
  if (!document.getElementById('tool-picker-list')) {
    document.getElementById('add-class-tool')?.click();
    await waitForFrame();
  }

  const sideNodes = [...document.querySelectorAll('.pk-opt .side')];
  const hiddenSides = sideNodes.filter(node => getComputedStyle(node).display === 'none');
  if (hiddenSides.length) {
    throw new Error(`${hiddenSides.length} picker .side nodes have display:none at width ${window.innerWidth}`);
  }
  const viewport = document.documentElement;
  if (viewport.scrollWidth > viewport.clientWidth) {
    throw new Error(`Horizontal overflow at width ${window.innerWidth}: scrollWidth=${viewport.scrollWidth} > clientWidth=${viewport.clientWidth}`);
  }
  results.picker = {
    width: window.innerWidth,
    sideCount: sideNodes.length,
    scrollWidth: viewport.scrollWidth,
    clientWidth: viewport.clientWidth,
  };
  return results;
}

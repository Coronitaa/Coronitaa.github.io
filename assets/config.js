// Site-wide settings. Edit only this file; the pages read it. Empty values hide the feature that needs them.
window.SITE_CONFIG = {
  // BLU Worker base URL. TODO(owner): replace <account> with the Cloudflare account subdomain after deploying.
  workerUrl: "https://refix-blu.blufix.workers.dev",

  // BlueStar public stats & newly-supported games feed Worker.
  bluestarApiUrl: "https://bluestar-api-worker.blustar.workers.dev",

  // Where a buyer writes if the payment went through but the code was lost. TODO(owner): email or link.
  contact: "",

  // PayPal REST app client id (public, safe in the page). TODO(owner): paste it; BLU payments stay disabled until then.
  paypalClientId: "BAAO-nrxY2tiN5HGY9OWLpxqT5CBQkcGHhoTDAmGV2UAjhLpNdEuZwAHfws5ssVMRu0ijAnzlegACpPg5I",

  // MercadoPago (Checkout Pro, ARS, Argentina) as a second way to pay for BLU. TODO(owner): set the Worker's
  // MP_* secrets/vars first (server/blu/README.md), then set mpEnabled to true. mpMinArs must match the Worker's MP_MIN_ARS.
  mpEnabled: true,
  mpMinArs: 8000,

  // Donations. TODO(owner): fill in the real links and addresses. Entries left empty are not shown, and the
  // whole "Support the project" block stays hidden while all of them are empty.
  donations: {
    githubSponsors: "", // https://github.com/sponsors/<user>
    paypal: "",         // https://www.paypal.com/donate/?hosted_button_id=...
    mercadoPago: "",    // https://mpago.la/...
    usdt: { network: "", address: "" } // network is required (for example TRC20 or ERC20), together with the address
  }
};

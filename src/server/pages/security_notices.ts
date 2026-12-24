/** The optional "Security notices" box on the Server settings page. The form
 * goes from the admin's browser to Buttondown's public embed endpoint, which
 * Buttondown documents as a plain HTML form: the answer may be a CAPTCHA or an
 * error page the person has to see. This server sends and stores nothing, and
 * no API key is involved. Only `email`, `tag` and `embed` have a name, so
 * nothing else can be submitted. */

export const SECURITY_NOTICES_ACTION =
  "https://buttondown.com/api/emails/embed-subscribe/co-maintainer";

export function securityNoticesCard(): string {
  return `<section class="card" id="security-notices"><div class="card-head"><div><h2>Security notices</h2><p>We send only security notices to this address. No other data leaves this server.</p></div></div>
    <form id="security-notices-form" method="post" action="${SECURITY_NOTICES_ACTION}" target="_blank" rel="noreferrer">
      <input type="hidden" name="tag" value="security">
      <input type="hidden" name="embed" value="1">
      <div class="card-body"><div class="fields one"><div class="field"><label for="security-email">Email address <span class="dim">(optional)</span></label><input class="inp" id="security-email" type="email" name="email" autocomplete="email" spellcheck="false" aria-describedby="security-email-err" required><p class="err" id="security-email-err" role="alert" hidden>Enter a valid email address.</p></div></div></div>
      <div class="card-foot"><span></span><button class="btn pri" type="submit">Save</button></div>
    </form></section>`;
}

/** Without this script the browser's own check of `required` and
 * `type="email"` holds the form back. With it the reason shows under the
 * field. A valid address is left to the browser to submit, into a new tab. */
export const SECURITY_NOTICES_SCRIPT = `
(function() {
  var form = document.getElementById("security-notices-form");
  if (!form) return;
  var field = document.getElementById("security-email");
  var err = document.getElementById("security-email-err");
  form.noValidate = true;
  form.addEventListener("submit", function(event) {
    if (field.checkValidity()) return;
    event.preventDefault();
    err.hidden = false;
    field.setAttribute("aria-invalid", "true");
    field.focus();
  });
  field.addEventListener("input", function() {
    err.hidden = true;
    field.removeAttribute("aria-invalid");
  });
})();
`;

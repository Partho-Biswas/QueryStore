/**
 * QueryStore password reset mailer (Google Apps Script web app).
 *
 * The QueryStore server POSTs { secret, to, code } here and this script emails the code
 * from the Google account that owns it. The wording is fixed on purpose: even if the
 * secret leaked, nobody could use this script to send their own text.
 *
 * Setup:
 *   1. Run setup() once and copy the secret it logs into MAIL_SCRIPT_SECRET.
 *   2. Deploy as a web app (execute as: Me, access: Anyone) and copy the /exec URL
 *      into MAIL_SCRIPT_URL.
 *
 * After changing this code, publish it with Deploy > Manage deployments > Edit > New version.
 */

function setup() {
  const properties = PropertiesService.getScriptProperties();
  if (!properties.getProperty('SECRET')) {
    properties.setProperty('SECRET', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  }
  console.log('MAIL_SCRIPT_SECRET=' + properties.getProperty('SECRET'));
}

function doPost(e) {
  try {
    const secret = PropertiesService.getScriptProperties().getProperty('SECRET');
    const request = JSON.parse(e.postData.contents);

    if (!secret || request.secret !== secret) {
      return reply({ ok: false, error: 'unauthorized' });
    }
    // One recipient only: MailApp treats commas as a list of addresses
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(request.to) || !/^\d{6}$/.test(request.code)) {
      return reply({ ok: false, error: 'invalid request' });
    }

    MailApp.sendEmail({
      to: request.to,
      name: 'QueryStore',
      subject: 'Your QueryStore password reset code',
      body: 'Your QueryStore password reset code is ' + request.code + '\n\n' +
        'It expires in 10 minutes and works once.\n' +
        'If you did not ask for this, ignore this email. Your password has not changed.'
    });
    return reply({ ok: true });
  } catch (error) {
    return reply({ ok: false, error: String(error) });
  }
}

// Apps Script web apps always answer HTTP 200, so success is reported in the body
function reply(result) {
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

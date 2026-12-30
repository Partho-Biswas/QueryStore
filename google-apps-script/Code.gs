/**
 * QueryStore mailer for one-time codes (Google Apps Script web app).
 *
 * The QueryStore server POSTs { secret, purpose, to, code } here and this script emails the code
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

const EMAILS = {
  'password-reset': {
    subject: 'Your QueryStore password reset code',
    intro: 'Your QueryStore password reset code is ',
    ignore: 'If you did not ask for this, ignore this email. Your password has not changed.'
  },
  'signup': {
    subject: 'Confirm your email for QueryStore',
    intro: 'Welcome to QueryStore! Your code to finish signing up is ',
    ignore: 'If you did not sign up, ignore this email. No account will be created.'
  },
  'email-change': {
    subject: 'Confirm your new email for QueryStore',
    intro: 'Your code to use this email address for your QueryStore account is ',
    ignore: 'If you did not ask for this, ignore this email. Nothing will change.'
  }
};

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

    // Servers from before there were several kinds of email send no purpose
    const email = EMAILS[request.purpose || 'password-reset'];
    if (!email) {
      return reply({ ok: false, error: 'unknown purpose' });
    }

    MailApp.sendEmail({
      to: request.to,
      name: 'QueryStore',
      subject: email.subject,
      body: email.intro + request.code + '\n\n' +
        'It expires in 10 minutes and works once.\n' + email.ignore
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

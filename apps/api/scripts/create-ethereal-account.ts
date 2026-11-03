// Creates a throwaway Ethereal SMTP account and prints the .env lines for it.
// Usage: npm run ethereal:create
// Ethereal never delivers mail to real inboxes; every message is viewable at https://ethereal.email.
import nodemailer from 'nodemailer';

const account = await nodemailer.createTestAccount();

console.log(`
# Ethereal account created — paste into .env
ETHEREAL_HOST=${account.smtp.host}
ETHEREAL_PORT=${account.smtp.port}
ETHEREAL_USER=${account.user}
ETHEREAL_PASS=${account.pass}

# View sent messages: https://ethereal.email/login (sign in with the user/pass above)
`);

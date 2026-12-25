/**
 * Runs once when the web app's server starts (Next.js instrumentation hook).
 *
 * Starts the sender of Save Page Now result mails (app/lib/save-mailer.ts), so mail for a save
 * that finished while nobody was looking — or while this app was restarting — still goes out.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { startSaveMailer } = await import('./app/lib/save-mailer');
  startSaveMailer();
}

// Shows one test notification with T3 Pet's app id. Run: npx electron tools/toast-test.js
const { app, Notification } = require('electron');
const path = require('path');

if (process.platform === 'win32') app.setAppUserModelId('dev.t3pet.desktop');

app.whenReady().then(() => {
  if (process.platform === 'darwin') {
    console.log('Note: unsigned dev builds on macOS may suppress notifications until allowed in System Settings → Notifications.');
  }
  const supported = Notification.isSupported();
  console.log('supported:', supported);
  if (!supported) {
    console.error('Desktop notifications are not supported in this environment.');
    process.exitCode = 1;
    app.quit();
    return;
  }
  const n = new Notification({
    title: 'Needs your decision: Test thread',
    body: 'Allow npm publish? (T3 Pet test notification)',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
  });
  const timer = setTimeout(() => app.quit(), 6000);
  n.on('show', () => console.log('shown'));
  n.on('failed', (_e, err) => {
    clearTimeout(timer);
    console.error('failed:', err);
    process.exitCode = 1;
    app.quit();
  });
  n.show();
});

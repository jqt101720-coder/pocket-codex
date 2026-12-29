// Isolated SDK process. The IPC channel is closed with the local controller.
import ngrok from '@ngrok/ngrok';
process.on('disconnect', () => process.exit());
process.once('message', async ({ port, token }) => {
  try {
    const listener = await ngrok.forward({
      authtoken: token,
      addr: '127.0.0.1:' + port,
      proto: 'http',
      schemes: ['https'],
      onStatusChange: (status) => process.send?.({ status }),
    });
    process.send({ url: listener.url().replace(/\/$/, '') });
  } catch (e) {
    const code = String(e.errorCode || e.message || '').match(/ERR_NGROK_\d+/)?.[0] || '';
    process.send?.({ error: true, code });
  }
});

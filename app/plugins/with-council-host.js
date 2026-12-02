const { AndroidConfig, withAndroidManifest, withGradleProperties } = require('expo/config-plugins');

const serviceName = 'expo.modules.councilhost.CouncilHostService';
const receiverName = 'expo.modules.councilhost.CouncilHostReceiver';
const permissions = [
  'INTERNET',
  'FOREGROUND_SERVICE',
  'FOREGROUND_SERVICE_SPECIAL_USE',
  'RECEIVE_BOOT_COMPLETED',
  'POST_NOTIFICATIONS',
];

module.exports = function withCouncilHost(config) {
  config = withAndroidManifest(config, mod => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    AndroidConfig.Permissions.ensurePermissions(mod.modResults, permissions);
    application.$['android:allowBackup'] = 'false';
    application.$['android:extractNativeLibs'] = 'true';
    application.$['android:usesCleartextTraffic'] = 'true';
    application.service = (application.service ?? []).filter(entry => entry.$['android:name'] !== serviceName);
    application.service.push({
      $: {
        'android:name': serviceName,
        'android:exported': 'false',
        'android:foregroundServiceType': 'specialUse',
      },
      property: [{
        $: {
          'android:name': 'android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE',
          'android:value': 'Supervises the local Council meeting HTTP host across app sessions',
        },
      }],
    });
    application.receiver = (application.receiver ?? []).filter(entry => entry.$['android:name'] !== receiverName);
    application.receiver.push({
      $: { 'android:name': receiverName, 'android:exported': 'false' },
      'intent-filter': [{
        action: ['BOOT_COMPLETED', 'MY_PACKAGE_REPLACED'].map(action => ({
          $: { 'android:name': 'android.intent.action.' + action },
        })),
      }],
    });
    return mod;
  });

  return withGradleProperties(config, mod => {
    mod.modResults = mod.modResults.filter(entry => entry.key !== 'expo.useLegacyPackaging');
    mod.modResults.push({ type: 'property', key: 'expo.useLegacyPackaging', value: 'true' });
    return mod;
  });
};

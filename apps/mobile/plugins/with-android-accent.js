// The app's accent in the Android theme (colorAccent). Native widgets read it:
// without it, Alert.alert dialogs ("Sign out?", "Delete?") get AppCompat's
// default teal buttons instead of the app's red.
const { AndroidConfig, withAndroidColors, withAndroidStyles } = require("expo/config-plugins");

const NAME = "colorAccent";

module.exports = function withAndroidAccent(config, { color }) {
    config = withAndroidColors(config, config => {
        config.modResults = AndroidConfig.Colors.assignColorValue(config.modResults, { name: NAME, value: color });
        return config;
    });
    return withAndroidStyles(config, config => {
        config.modResults = AndroidConfig.Styles.assignStylesValue(config.modResults, {
            add: true,
            parent: AndroidConfig.Styles.getAppThemeGroup(),
            name: NAME,
            value: `@color/${NAME}`,
        });
        return config;
    });
};

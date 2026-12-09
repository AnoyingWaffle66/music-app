# Rust calls these over JNI by name.
-keep class expo.modules.musiccore.NativeCore { *; }
-keep interface expo.modules.musiccore.NativeCore$Listener { *; }
-keep class * implements expo.modules.musiccore.NativeCore$Listener { *; }
# youtubedl-android reads its JSON with Jackson.
-keep class com.yausername.** { *; }
-dontwarn com.yausername.**
# Its unzip (commons-compress) makes zip extra-field classes by reflection.
-keep class org.apache.commons.compress.** { *; }
-dontwarn org.apache.commons.compress.**
# expo-audio's player finds the equalizer by name (see the expo-audio patch).
-keep class expo.modules.musiccore.EqualizerHook { *; }

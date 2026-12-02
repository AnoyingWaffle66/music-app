# Release builds (R8) for the music-ssh module.

# JDK-only classes in code paths Android never takes: eddsa's X.509 key
# check, and sshj's Kerberos (GSSAPI) sign-in, which the app doesn't use.
-dontwarn sun.security.x509.X509Key
-dontwarn javax.security.auth.login.**
-dontwarn org.ietf.jgss.**

# sshj, BouncyCastle and eddsa pick algorithms and providers by class name
# (reflection), so shrinking or renaming them breaks SSH at runtime.
-keep class net.schmizz.** { *; }
-keep class com.hierynomus.** { *; }
-keep class org.bouncycastle.** { *; }
-keep class net.i2p.crypto.eddsa.** { *; }
-dontwarn org.bouncycastle.**
-dontwarn org.slf4j.**
-dontwarn javax.naming.**

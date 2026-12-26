plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.chouaibe.sovereignagent"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.chouaibe.sovereignagent"
        minSdk = 26
        targetSdk = 35
        versionCode = 2
        versionName = "1.1.0"
    }

    signingConfigs {
        create("release") {
            val ksPath = System.getenv("SOVEREIGN_KEYSTORE")
                ?: "${rootProject.projectDir}/sovereign-release.jks"
            storeFile = file(ksPath)
            storePassword = System.getenv("SOVEREIGN_STORE_PASS") ?: "sovereign2026"
            keyAlias = System.getenv("SOVEREIGN_KEY_ALIAS") ?: "sovereign"
            keyPassword = System.getenv("SOVEREIGN_KEY_PASS") ?: "sovereign2026"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.work:work-runtime-ktx:2.9.1")
}

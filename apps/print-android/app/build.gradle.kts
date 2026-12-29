import javax.inject.Inject
import org.gradle.process.ExecOperations

plugins {
    id("com.android.application")
}

val nucleo = rootProject.file("nucleo")

android {
    namespace = "online.vendix.print"
    compileSdk = 36
    ndkVersion = "29.0.14206865"

    defaultConfig {
        applicationId = "online.vendix.print"
        minSdk = 26
        targetSdk = 36
        // Una sola versión para la app y su núcleo.
        val version = Regex("""(?m)^version = "(\d+)\.(\d+)\.(\d+)"""").find(nucleo.resolve("Cargo.toml").readText())!!
        val (major, minor, patch) = version.destructured
        // `-Psiguiente`: la misma app como si fuera la próxima versión, para probar que se instala encima.
        val next = providers.gradleProperty("siguiente").isPresent
        versionName = "$major.$minor.$patch" + if (next) "-siguiente" else ""
        versionCode = major.toInt() * 10_000 + minor.toInt() * 100 + patch.toInt() + if (next) 1 else 0
        // Los del núcleo. JNA trae otros en los que la app no abriría.
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
    }

    buildTypes {
        release {
            // La firma de depuración de quien compila. La de Vendix la pone Actions al final
            // (print-android.yml): la llave nunca va en el repositorio ni pasa por Gradle.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    // Lo usa el puente que genera UniFFI.
    implementation("net.java.dev.jna:jna:5.19.1@aar")
}

/** Compila el núcleo para cada procesador. */
abstract class BuildCore @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:Internal
    abstract val folder: DirectoryProperty

    @get:Input
    abstract val ndk: Property<String>

    @get:OutputDirectory
    abstract val output: DirectoryProperty

    @TaskAction
    fun build() {
        exec.exec {
            workingDir(folder)
            environment("ANDROID_NDK_HOME", ndk.get())
            commandLine(
                "cargo", "ndk", "--platform", "26",
                "-t", "arm64-v8a", "-t", "armeabi-v7a", "-t", "x86_64",
                "-o", output.get().asFile.path,
                "build", "--locked", "--release", "--lib",
            )
        }
    }
}

/** Escribe el lado de Kotlin del puente. */
abstract class BuildBridge @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:Internal
    abstract val folder: DirectoryProperty

    @get:OutputDirectory
    abstract val output: DirectoryProperty

    @TaskAction
    fun build() {
        // De la biblioteca de este computador: a la de la app se le quitan los nombres.
        exec.exec {
            workingDir(folder)
            commandLine("cargo", "build", "--locked", "--features", "bindgen")
        }
        val library = folder.get().asFile.resolve("target/debug").listFiles()!!
            .first { it.name.matches(Regex("""libvendix_print_android\.(so|dylib)""")) }
        exec.exec {
            workingDir(folder)
            commandLine(
                "cargo", "run", "--locked", "--features", "bindgen", "--bin", "uniffi-bindgen", "--",
                "generate", library.path, "--language", "kotlin", "--no-format",
                "--out-dir", output.get().asFile.path,
            )
        }
    }
}

// Cargo sabe si algo cambió: se le pregunta siempre.
val buildCore = tasks.register<BuildCore>("buildCore") {
    folder = nucleo
    ndk = androidComponents.sdkComponents.ndkDirectory.map { it.asFile.path }
    outputs.upToDateWhen { false }
}
val buildBridge = tasks.register<BuildBridge>("buildBridge") {
    folder = nucleo
    outputs.upToDateWhen { false }
}
androidComponents {
    onVariants { variant ->
        variant.sources.jniLibs!!.addGeneratedSourceDirectory(buildCore, BuildCore::output)
        variant.sources.kotlin!!.addGeneratedSourceDirectory(buildBridge, BuildBridge::output)
    }
}

#!/usr/bin/env pwsh
# 构建 Android 冒烟层用的 x86_64 profile APK（包名 com.epubstart.reader.profile）。
# 步骤与 ANDROID_STORAGE_ACCEPTANCE.md:45-71 一致，但所有路径都从仓库根推导，
# 因此在任何工作树里都能跑；不切换当前目录（npm 用 --prefix，cargo 用 --manifest-path，Gradle 用 --project-dir）。
param(
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..' '..')).Path,
  [switch]$GradleOnly
)

$ErrorActionPreference = 'Stop'

# 工具链路径不写死本机：优先环境变量，NDK 未指定时取 SDK ndk\ 下最新一个版本。
$Sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { throw '未设置 ANDROID_HOME / ANDROID_SDK_ROOT，无法定位 Android SDK。' }
$NdkHome = $env:ANDROID_NDK_HOME
if (-not $NdkHome) {
  $NdkRoot = Join-Path $Sdk 'ndk'
  $NdkVersions = @(Get-ChildItem -LiteralPath $NdkRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
  if ($NdkVersions.Count -eq 0) { throw "在 $NdkRoot 下找不到 NDK；请通过 SDK Manager 安装，或设置 ANDROID_NDK_HOME。" }
  $NdkHome = $NdkVersions[0].FullName
}
$NdkBin = Join-Path $NdkHome 'toolchains\llvm\prebuilt\windows-x86_64\bin'
if (-not (Test-Path -LiteralPath $NdkBin)) { throw "NDK LLVM 工具链不存在：$NdkBin（非 Windows 主机或未完整安装）。" }
$JavaHome = $env:JAVA_HOME
if (-not $JavaHome) { throw '未设置 JAVA_HOME（需要 JDK 17）。' }

foreach ($c in 'node', 'npm.cmd', 'cargo') {
  if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { throw "PATH 里找不到 $c。" }
}

# Tauri CLI 生成的 Gradle 集成文件未纳入 git；缺失时给出能看懂的提示。
foreach ($n in 'tauri.settings.gradle', 'app\tauri.build.gradle.kts', 'app\tauri.properties') {
  $p = Join-Path $Repo "src-tauri\gen\android\$n"
  if (-not (Test-Path -LiteralPath $p)) {
    throw "缺少 $p（由 tauri android init 生成、未纳入 git）。从主仓库复制同名文件，或在该工作树执行 tauri android init。"
  }
}

$env:ANDROID_HOME = $Sdk
$env:ANDROID_SDK_ROOT = $Sdk
$env:ANDROID_NDK_HOME = $NdkHome
$env:CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER = Join-Path $NdkBin 'x86_64-linux-android24-clang.cmd'
$env:CC_x86_64_linux_android = Join-Path $NdkBin 'x86_64-linux-android24-clang.cmd'
$env:AR_x86_64_linux_android = Join-Path $NdkBin 'llvm-ar.exe'

if (-not $GradleOnly) {
Write-Host '[1/6] npm ci (root)'
& npm.cmd --prefix $Repo ci --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'root npm ci failed.' }

Write-Host '[2/6] npm ci (epubstart-e2e)'
& npm.cmd --prefix (Join-Path $Repo 'epubstart-e2e') ci --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'epubstart-e2e npm ci failed.' }

Write-Host '[3/6] frontend build'
& npm.cmd --prefix $Repo run build
if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed.' }

Write-Host '[4/6] sync dist -> android assets'
$AssetDir = Join-Path $Repo 'src-tauri\gen\android\app\src\main\assets'
New-Item -ItemType Directory -Force -Path $AssetDir | Out-Null
Get-ChildItem -LiteralPath $AssetDir -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
Get-ChildItem -LiteralPath (Join-Path $Repo 'dist') -Force | Copy-Item -Destination $AssetDir -Recurse -Force

Write-Host '[5/6] cargo x86_64-linux-android release (custom-protocol)'
& cargo build --manifest-path (Join-Path $Repo 'src-tauri\Cargo.toml') --target x86_64-linux-android --release --features custom-protocol
if ($LASTEXITCODE -ne 0) { throw 'x86_64 Rust build failed.' }

$JniDir = Join-Path $Repo 'src-tauri\gen\android\app\src\main\jniLibs\x86_64'
New-Item -ItemType Directory -Force -Path $JniDir | Out-Null
Copy-Item -LiteralPath (Join-Path $Repo 'src-tauri\target\x86_64-linux-android\release\libepub_start_lib.so') -Destination (Join-Path $JniDir 'libepub_start_lib.so') -Force
}

Write-Host '[6/6] gradle :app:assembleX86_64Profile :app:bundleX86_64Profile'
$env:JAVA_HOME = $JavaHome
$GradleTmp = Join-Path $Repo 'src-tauri\target\codex-gradle-jvm-tmp'
New-Item -ItemType Directory -Force -Path $GradleTmp | Out-Null
$env:GRADLE_OPTS = '-Djava.io.tmpdir=' + $GradleTmp
& (Join-Path $Repo 'src-tauri\gen\android\gradlew.bat') --project-dir (Join-Path $Repo 'src-tauri\gen\android') --no-daemon '-Pkotlin.compiler.execution.strategy=in-process' :app:assembleX86_64Profile :app:bundleX86_64Profile -x rustBuildX86_64Profile
if ($LASTEXITCODE -ne 0) { throw 'x86_64 profile packaging failed.' }

$Apk = Join-Path $Repo 'src-tauri\gen\android\app\build\outputs\apk\x86_64\profile\app-x86_64-profile.apk'
if (-not (Test-Path -LiteralPath $Apk)) { throw "profile APK 未生成：$Apk" }
Write-Host ('PROFILE_APK=' + $Apk)
Write-Host ('PROFILE_APK_SHA256=' + (Get-FileHash -Algorithm SHA256 -LiteralPath $Apk).Hash)
Write-Host ('PROFILE_APK_BYTES=' + (Get-Item -LiteralPath $Apk).Length)

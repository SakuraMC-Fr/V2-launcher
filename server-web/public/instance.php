<?php
declare(strict_types=1);

/**
 * Génère le manifeste attendu par le launcher à partir de l'arborescence
 * située dans ./instances/ et de la configuration déclarée dans ../config/config.php.
 */

header('Content-Type: application/json; charset=utf-8');
header('Access-Control-Allow-Origin: *');

$instancesRoot = realpath(__DIR__ . '/instances');
$globalConfig = loadConfig(__DIR__ . '/../config/config.php');
$registeredInstances = is_array($globalConfig['instances'] ?? null) ? $globalConfig['instances'] : [];
@set_time_limit(0);

if ($instancesRoot === false || !is_dir($instancesRoot)) {
    http_response_code(500);
    echo json_encode([
        'error' => true,
        'message' => 'Instances directory not found. Expected path: ' . (__DIR__ . '/instances')
    ]);
    exit;
}

/**
 * Charge un fichier PHP ou JSON et retourne un tableau associatif.
 */
function loadConfig(?string $path): array
{
    if ($path === null || !file_exists($path)) {
        return [];
    }

    $extension = strtolower(pathinfo($path, PATHINFO_EXTENSION));
    if ($extension === 'php') {
        $config = include $path;
        return is_array($config) ? $config : [];
    }

    if ($extension === 'json') {
        $json = file_get_contents($path);
        $config = json_decode($json ?: '', true);
        return is_array($config) ? $config : [];
    }

    return [];
}

function httpGetJson(string $url): ?array
{
    try {
        $context = stream_context_create([
            'http' => [
                'timeout' => 10,
                'user_agent' => 'Flexberry-Launcher'
            ]
        ]);
        $data = @file_get_contents($url, false, $context);
        if ($data === false) {
            return null;
        }
        $decoded = json_decode($data, true);
        return json_last_error() === JSON_ERROR_NONE ? $decoded : null;
    } catch (Throwable $e) {
        return null;
    }
}

function fetchMojangVersionManifest(string $versionId): ?array
{
    static $versionIndex = null;
    static $cache = [];

    if (isset($cache[$versionId])) {
        return $cache[$versionId];
    }

    if ($versionIndex === null) {
        $versionIndex = httpGetJson('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
    }

    if (!is_array($versionIndex) || !isset($versionIndex['versions'])) {
        return null;
    }

    foreach ($versionIndex['versions'] as $entry) {
        if (($entry['id'] ?? null) === $versionId && isset($entry['url'])) {
            $manifest = httpGetJson($entry['url']);
            if (is_array($manifest)) {
                $cache[$versionId] = $manifest;
                return $manifest;
            }
        }
    }

    return null;
}

function mergeManifests(array $base, array $patch): array
{
    foreach ($patch as $key => $value) {
        if (is_array($value) && isset($base[$key]) && is_array($base[$key])) {
            $base[$key] = mergeManifests($base[$key], $value);
        } else {
            $base[$key] = $value;
        }
    }
    return $base;
}

function normaliseManifestInput($manifest)
{
    if (is_array($manifest)) {
        return $manifest;
    }
    if (is_string($manifest)) {
        $decoded = json_decode($manifest, true);
        if (json_last_error() === JSON_ERROR_NONE) {
            return $decoded;
        }
    }
    return null;
}

function resolveInlineManifest(array $mergedConfig, array $meta, array $loader): ?array
{
    if (isset($mergedConfig['version_manifest'])) {
        $manifest = normaliseManifestInput($mergedConfig['version_manifest']);
        if ($manifest !== null) {
            return $manifest;
        }
    }

    $patch = null;
    if (isset($mergedConfig['version_patch'])) {
        $patch = normaliseManifestInput($mergedConfig['version_patch']);
    } elseif (isset($mergedConfig['versionManifestPatch'])) {
        $patch = normaliseManifestInput($mergedConfig['versionManifestPatch']);
    }

    if ($patch !== null) {
        $baseVersionId = $patch['inheritsFrom']
            ?? $patch['minecraftVersion']
            ?? $loader['minecraft']
            ?? $meta['minecraftVersion']
            ?? null;

        $base = [];
        if ($baseVersionId) {
            $baseManifest = fetchMojangVersionManifest($baseVersionId);
            if (is_array($baseManifest)) {
                $base = $baseManifest;
            }
        }

        return mergeManifests($base, $patch);
    }

    return null;
}

/**
 * Déduit l’URL de base publique selon la requête courante.
 */
function buildBaseUrl(): string
{
    $https = $_SERVER['HTTPS'] ?? null;
    $scheme = (!empty($https) && $https !== 'off') ? 'https' : 'http';
    $host = $_SERVER['HTTP_HOST'] ?? 'localhost';
    $scriptDir = dirname($_SERVER['SCRIPT_NAME'] ?? '') ?: '';
    return rtrim($scheme . '://' . $host . '/' . ltrim($scriptDir, '/'), '/');
}

/**
 * Construit une URL publique depuis un chemin relatif.
 */
function buildPublicUrl(string $baseUrl, string $relativePath): string
{
    $segments = array_map(
        'rawurlencode',
        array_filter(explode('/', str_replace('\\', '/', $relativePath)), static fn ($segment) => $segment !== '')
    );
    return rtrim($baseUrl, '/') . '/' . implode('/', $segments);
}

/**
 * Construit la description standard d’un fichier.
 */
function makeFileDescriptor(string $absolutePath, string $relativePath, string $baseUrl): array
{
    return [
        'name' => basename($relativePath),
        'path' => $relativePath,
        'url' => buildPublicUrl($baseUrl, $relativePath),
        'sha1' => sha1_file($absolutePath),
        'size' => filesize($absolutePath)
    ];
}

/**
 * Collecte récursivement les fichiers d'un dossier et les mappe avec leur URL publique.
 */
function collectDirectory(string $directory, string $instanceUrlBase, string $prefix = ''): array
{
    if (!is_dir($directory)) {
        return [];
    }

    $result = [];
    $iterator = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($directory, FilesystemIterator::SKIP_DOTS)
    );

    foreach ($iterator as $fileInfo) {
        if (!$fileInfo->isFile()) {
            continue;
        }

        $relative = substr($fileInfo->getPathname(), strlen($directory) + 1);
        $relative = str_replace('\\', '/', $relative);
        $relative = ltrim($relative, '/');
        $prefixed = $prefix !== '' ? rtrim($prefix, '/') . '/' . $relative : $relative;
        $result[] = makeFileDescriptor($fileInfo->getPathname(), $prefixed, $instanceUrlBase);
    }

    return array_values($result);
}

/**
 * Normalise la section loader (compatibilité avec anciennes clés).
 */
function normalizeLoader(array $config): array
{
    $loader = $config['loader'] ?? $config['loadder'] ?? [];
    if (!is_array($loader)) {
        $loader = [];
    }

    return [
        'minecraft' => $loader['minecraft_version'] ?? $loader['minecraft'] ?? null,
        'type' => $loader['type'] ?? $loader['loadder_type'] ?? null,
        'version' => $loader['version'] ?? $loader['loadder_version'] ?? null,
        'java_component' => $loader['java_component'] ?? $loader['java'] ?? null
    ];
}

/**
 * Normalise la section vérification.
 */
function normalizeVerification(array $config): array
{
    $verification = $config['verification'] ?? $config['checks'] ?? [];
    if (!is_array($verification)) {
        $verification = [];
    }

    $mods = $verification['mods'] ?? $verification['check_mods'] ?? $verification['checkMods'] ?? $verification['enforce_mods'] ?? false;
    $files = $verification['files'] ?? $verification['check_files'] ?? $verification['checkFiles'] ?? $verification['enforce_files'] ?? false;

    return [
        'mods' => (bool)$mods,
        'files' => (bool)$files
    ];
}

/**
 * Convertit un chemin optionnel en URL si le fichier existe réellement.
 */
function resolveOptionalUrl(?string $value, string $instancePath, string $instanceUrlBase): ?string
{
    if (!$value) {
        return null;
    }

    if (filter_var($value, FILTER_VALIDATE_URL)) {
        return $value;
    }

    $relative = ltrim(str_replace('\\', '/', $value), '/');
    $absolute = $instancePath . DIRECTORY_SEPARATOR . $relative;
    if (file_exists($absolute)) {
        return buildPublicUrl($instanceUrlBase, $relative);
    }

    return $value;
}

$instancesBaseUrl = buildBaseUrl() . '/instances';
$latestId = null;
$verifyModsAggregate = false;
$verifyFilesAggregate = false;
$instances = [];

$directories = array_values(array_filter(
    scandir($instancesRoot),
    static fn ($item) => $item !== '.' && $item !== '..' && is_dir($instancesRoot . DIRECTORY_SEPARATOR . $item)
));

sort($directories);

foreach ($directories as $instanceId) {
    $instancePath = $instancesRoot . DIRECTORY_SEPARATOR . $instanceId;
    $instanceUrlBase = $instancesBaseUrl . '/' . rawurlencode($instanceId);

    $meta = loadConfig($instancePath . DIRECTORY_SEPARATOR . 'meta.json');
    $instanceConfig = loadConfig($instancePath . DIRECTORY_SEPARATOR . 'config.php');
    $globalInstanceConfig = $registeredInstances[$instanceId] ?? [];
    $mergedConfig = array_replace_recursive($globalInstanceConfig, $instanceConfig);
    $loaderSource = array_replace_recursive($mergedConfig, $meta);
    $loader = normalizeLoader($loaderSource);
    $verification = normalizeVerification($mergedConfig);
    $inlineManifest = resolveInlineManifest($mergedConfig, $meta, $loader);
    if (is_string($inlineManifest)) {
        $decodedManifest = json_decode($inlineManifest, true);
        if (json_last_error() === JSON_ERROR_NONE) {
            $inlineManifest = $decodedManifest;
        } else {
            $inlineManifest = null;
        }
    }
    $loaderInstallerRaw = null;
    if (isset($mergedConfig['loader']) && is_array($mergedConfig['loader']) && array_key_exists('installer', $mergedConfig['loader'])) {
        $loaderInstallerRaw = $mergedConfig['loader']['installer'];
    } elseif (isset($mergedConfig['installer'])) {
        $loaderInstallerRaw = $mergedConfig['installer'];
    }
    $loaderInstaller = resolveOptionalUrl($loaderInstallerRaw ?? null, $instancePath, $instanceUrlBase);
    if (!$loaderInstaller && !empty($loader['type']) && !empty($loader['version'])) {
        $loaderType = strtolower($loader['type']);
        $loaderVersion = $loader['version'];
        if ($loaderType === 'neoforge') {
            $loaderInstaller = "https://maven.neoforged.net/releases/net/neoforged/neoforge/{$loaderVersion}/neoforge-{$loaderVersion}-installer.jar";
        } elseif ($loaderType === 'forge') {
            $loaderInstaller = "https://maven.minecraftforge.net/net/minecraftforge/forge/{$loaderVersion}/forge-{$loaderVersion}-installer.jar";
        }
    }

    $loadderLegacy = $mergedConfig['loadder'] ?? $mergedConfig['loaderLegacy'] ?? [];
    if (!is_array($loadderLegacy) || empty($loadderLegacy)) {
        $loadderLegacy = [
            'minecraft_version' => $loader['minecraft'],
            'loadder_type' => $loader['type'],
            'loadder_version' => $loader['version']
        ];
    } else {
        $loadderLegacy = array_filter([
            'minecraft_version' => $loadderLegacy['minecraft_version'] ?? $loader['minecraft'],
            'loadder_type' => $loadderLegacy['loadder_type'] ?? $loadderLegacy['type'] ?? $loader['type'],
            'loadder_version' => $loadderLegacy['loadder_version'] ?? $loadderLegacy['version'] ?? $loader['version']
        ], static fn ($value) => $value !== null && $value !== '');
    }
    $verifyFlag = array_key_exists('verify', $mergedConfig) ? (bool)$mergedConfig['verify'] : (bool)($verification['mods'] || $verification['files']);
    $ignoredList = array_values(array_filter(array_map('strval', (array)($mergedConfig['ignored'] ?? []))));

    $versionJsonPath = $instancePath . DIRECTORY_SEPARATOR . 'version.json';
    if (!is_file($versionJsonPath)) {
        $candidates = glob($instancePath . DIRECTORY_SEPARATOR . '*.json');
        $versionJsonPath = $candidates[0] ?? null;
    }

    $inlineJsonString = null;
    $versionJsonExists = is_file($versionJsonPath);
    if (!$versionJsonExists && $inlineManifest === null) {
        // Impossible de produire un manifeste valide
        continue;
    }

    $versionJarPath = $instancePath . DIRECTORY_SEPARATOR . 'client.jar';
    if (!is_file($versionJarPath)) {
        $jarCandidates = glob($instancePath . DIRECTORY_SEPARATOR . '*.jar');
        $versionJarPath = $jarCandidates[0] ?? null;
    }

    $versionJsonFile = $versionJsonExists
        ? basename($versionJsonPath)
        : $instanceId . '.json';
    $hasLocalJar = is_string($versionJarPath) && $versionJarPath !== '' && is_file($versionJarPath);
    $versionJarFile = $hasLocalJar ? basename($versionJarPath) : null;

    if (!$versionJsonExists && $inlineManifest !== null) {
        $inlineJsonString = is_string($inlineManifest)
            ? $inlineManifest
            : json_encode($inlineManifest, JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
    }
    if ($inlineJsonString === null) {
        $inlineJsonString = '';
    }

    $version = [
        'json' => $versionJsonExists
            ? [
                'url' => buildPublicUrl($instancesBaseUrl, $instanceId . '/' . $versionJsonFile),
                'sha1' => sha1_file($versionJsonPath),
                'size' => filesize($versionJsonPath)
            ]
            : [
                'inline' => true,
                'sha1' => sha1($inlineJsonString ?? ''),
                'size' => strlen($inlineJsonString ?? '')
            ]
    ];
    $version['json']['path'] = $versionJsonFile;
    if ($hasLocalJar && $versionJarFile) {
        $version['jar'] = [
            'url' => buildPublicUrl($instancesBaseUrl, $instanceId . '/' . $versionJarFile),
            'sha1' => sha1_file($versionJarPath),
            'size' => filesize($versionJarPath)
        ];
    }

    $mods = collectDirectory($instancePath . DIRECTORY_SEPARATOR . 'mods', $instanceUrlBase, 'mods');
    $resourcepacks = collectDirectory($instancePath . DIRECTORY_SEPARATOR . 'resourcepacks', $instanceUrlBase, 'resourcepacks');
    $shaderpacks = collectDirectory($instancePath . DIRECTORY_SEPARATOR . 'shaderpacks', $instanceUrlBase, 'shaderpacks');
    $configs = collectDirectory($instancePath . DIRECTORY_SEPARATOR . 'config', $instanceUrlBase, 'config');
    $scripts = collectDirectory($instancePath . DIRECTORY_SEPARATOR . 'scripts', $instanceUrlBase, 'scripts');

    $additionalFiles = [];
    $dirIterator = new DirectoryIterator($instancePath);
    foreach ($dirIterator as $fileInfo) {
        if (!$fileInfo->isFile()) {
            continue;
        }
        $filename = $fileInfo->getFilename();
        if (in_array($filename, ['meta.json', 'config.php', $versionJsonFile, $versionJarFile], true)) {
            continue;
        }
        $additionalFiles[] = makeFileDescriptor(
            $fileInfo->getPathname(),
            $filename,
            $instanceUrlBase
        );
    }

    $files = array_merge($resourcepacks, $shaderpacks, $configs, $scripts, $additionalFiles);

    $javaComponent = $meta['javaComponent']
        ?? $meta['java']
        ?? $loader['java_component']
        ?? 'jre-legacy';

    $manifestVersionHint = is_array($inlineManifest)
        ? ($inlineManifest['minecraftVersion'] ?? $inlineManifest['inheritsFrom'] ?? null)
        : null;
    $type = $meta['type'] ?? $mergedConfig['type'] ?? 'release';
    $minecraftVersion = $meta['minecraftVersion'] ?? $loader['minecraft'] ?? $manifestVersionHint ?? null;
    $loaderType = $loader['type'] ?? null;
    $loaderVersion = $loader['version'] ?? null;
    $icon = resolveOptionalUrl($meta['icon'] ?? $mergedConfig['icon'] ?? null, $instancePath, $instanceUrlBase);
    $memory = $mergedConfig['memory'] ?? null;
    $gameDirectory = $mergedConfig['game_directory'] ?? $mergedConfig['gameDirectory'] ?? null;

    $releaseTime = $versionJsonExists ? filemtime($versionJsonPath) : time();
    $updatedCandidate = null;
    if (!$versionJsonExists && is_array($inlineManifest)) {
        if (isset($inlineManifest['releaseTime'])) {
            $parsedRelease = strtotime((string)$inlineManifest['releaseTime']);
            if ($parsedRelease !== false) {
                $releaseTime = $parsedRelease;
            }
        }
        if (isset($inlineManifest['time'])) {
            $parsedTime = strtotime((string)$inlineManifest['time']);
            if ($parsedTime !== false) {
                $updatedCandidate = $parsedTime;
            }
        }
    }
    $updatedTime = $hasLocalJar ? filemtime($versionJarPath) : null;
    if ($updatedTime === null && $updatedCandidate !== null) {
        $updatedTime = $updatedCandidate;
    }

    $manifestEntry = [
        'id' => $instanceId,
        'name' => $meta['name'] ?? $mergedConfig['name'] ?? $instanceId,
        'type' => $type,
        'icon' => $icon,
        'javaComponent' => $javaComponent,
        'java' => $javaComponent,
        'minecraftVersion' => $minecraftVersion,
        'version' => $version,
        'mods' => $mods,
        'files' => $files,
        'remotePath' => 'instances/' . $instanceId,
        'loader' => array_filter([
            'type' => $loaderType,
            'version' => $loaderVersion,
            'minecraft' => $minecraftVersion,
            'java_component' => $javaComponent,
            'installer' => $loaderInstaller
        ]),
        'loadder' => $loadderLegacy,
        'verification' => $verification,
        'verify' => $verifyFlag,
        'ignored' => $ignoredList,
        'memory' => $memory !== null ? (int)$memory : null,
        'gameDirectory' => $gameDirectory ?: null,
        'releaseTime' => $releaseTime ? date(DATE_ATOM, $releaseTime) : null,
        'updatedAt' => $updatedTime ? date(DATE_ATOM, $updatedTime) : null
    ];

    if ($inlineManifest !== null) {
        $manifestEntry['versionManifest'] = $inlineManifest;
    }

    // Nettoyage des champs null
    $manifestEntry = array_filter(
        $manifestEntry,
        static fn ($value) => $value !== null && $value !== []
    );

    $instances[] = $manifestEntry;

    $verifyModsAggregate = $verifyModsAggregate || $verification['mods'];
    $verifyFilesAggregate = $verifyFilesAggregate || $verification['files'];

    if (($mergedConfig['latest'] ?? $meta['latest'] ?? false) === true) {
        $latestId = $instanceId;
    }
}

if ($latestId === null && !empty($instances)) {
    $latestId = $instances[0]['id'];
}

echo json_encode([
    'latest' => [
        'release' => $latestId
    ],
    'instances' => $instances,
    'verifyMods' => $verifyModsAggregate,
    'verifyFiles' => $verifyFilesAggregate
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);

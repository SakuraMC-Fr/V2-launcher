<?php

return [
    // Configuration par instance (clé = nom du dossier dans instances/)
    'instances' => [
        'ATM10' => [
            'loader' => [
                'minecraft_version' => '1.21.1',
                'type' => 'neoforge',
                'version' => '21.1.209',
                'installer' => 'https://maven.neoforged.net/releases/net/neoforged/neoforge/21.1.209/neoforge-21.1.209-installer.jar'
            ],
            'loadder' => [
                'minecraft_version' => '1.21.1',
                'loadder_type' => 'neoforge',
                'loadder_version' => '21.1.209'
            ],
            'verification' => [
                'mods' => true,
                'files' => true
            ],
            'verify' => true,
            'ignored' => [
                'config',
                'logs',
                'resourcepacks',
                'saves',
                'screenshots',
                'shaderpacks',
                'options.txt',
                'keybind_bundles.json'
            ],
            'version_patch' => json_decode(
                file_get_contents(__DIR__ . '/../data/neoforge-21.1.209.json'),
                true
            ),
            'latest' => true
        ]
    ]
];

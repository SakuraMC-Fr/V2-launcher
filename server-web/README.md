# Flexberry Remote Server (Arborescence)

Ce mini serveur web génère automatiquement le manifeste attendu par le lanceur en analysant votre arborescence. Aucun `manifest.json` manuel.

## Structure attendue

```
public/
  instance.php
config/
  config.php          # Déclare chaque instance et ses paramètres
instances/
  ATM10/
    meta.json         # Métadonnées optionnelles (JSON)
    config.php        # Surcharges locales (PHP)
    version.json      # Manifest officiel de la version Minecraft
    client.jar        # Jar du client
    mods/
      MOD.jar
      MOD2.jar
    resourcepacks/
      pack.zip
    config/
      ...
    shaderpacks/
      ...
    scripts/
      ...
  AutrePack/
    ...
```

- Chaque dossier sous `instances/` correspond à une version distribuée.
- `config.php` et `meta.json` sont optionnels mais permettent de personnaliser le loader, les vérifications, le nom affiché, etc.
- `client.jar` est optionnel : si vous ne le fournissez pas, indiquez un `version_patch`/`version_manifest` pour que le launcher télécharge le jar d'origine (ou celui défini dans le manifest) automatiquement.

## Configuration (`config/config.php`)

Ce fichier retourne un tableau avec uniquement des entrées par instance. Exemple :

```php
<?php
return [
  'instances' => [
    'ATM10' => [
      'loader' => [
        'minecraft_version' => '1.20.1',
        'type' => 'forge',
        'version' => '47.1.43',
        'java_component' => 'jre-17'
      ],
    'loadder' => [                   // compatibilité avec l'ancien lanceur
      'minecraft_version' => '1.20.1',
      'loadder_type' => 'forge',
      'loadder_version' => '47.1.43'
    ],
      'verification' => [
        'mods' => true,
        'files' => true
      ],
      'verify' => true,                // booléen global utilisé par l'ancien lanceur
      'ignored' => [                   // dossiers/fichiers à laisser tranquilles
        'config',
        'logs',
        'resourcepacks',
        'saves',
        'screenshots',
        'shaderpacks',
        'options.txt',
        'keybind_bundles.json'
      ],
      'version_patch' => json_decode(    // patch appliqué au manifest vanilla (permet de ne pas héberger le .json)
        file_get_contents(__DIR__ . '/../data/neoforge-21.1.209.json'),
        true
      ),
      'type' => 'release',
      'latest' => true
    ]
  ]
];
```

Optionnellement, chaque instance peut disposer d’un `instances/<ID>/config.php` qui surcharge les clés `loader`, `verification`, `type`, `latest`, etc. Le merge se fait dans l’ordre :

1. `config/config.php` (`instances[ID]`)
2. `instances/<ID>/config.php`
3. `instances/<ID>/meta.json` (pour les champs d’affichage ou de loader)

### Manifeste inline

Si vous ne souhaitez pas héberger un fichier `version.json`, vous pouvez soit fournir son contenu complet via `version_manifest`, soit définir `version_patch` (comme ci-dessus). Le serveur se chargera de fusionner ce patch avec le manifest vanilla correspondant (via Mojang) et d’envoyer le résultat au launcher, qui écrira automatiquement le fichier local.

## Métadonnées (`meta.json`)

`meta.json` peut renommer l’instance ou préciser une version :

```json
{
  "name": "All The Mods 10",
  "javaComponent": "jre-17",
  "minecraftVersion": "1.20.1"
}
```

## Déploiement

```bash
# Copier les fichiers sur votre hébergement
scp -r public config instances user@hebergeur:/var/www/html/launcher
```

Mettez ensuite à jour `src/config/remoteServer.json` dans le lanceur avec l’URL de `instance.php` (par ex. `https://votre-domaine/launcher/instance.php`).

## Notes

- Les SHA1 et tailles sont calculés automatiquement pour chaque fichier.
- Les sous-dossiers connus (`mods`, `resourcepacks`, `config`, `shaderpacks`, `scripts`) sont exposés dans le manifeste.
- Les options de vérification (`mods`, `files`) ainsi que les anciens champs (`verify`, `ignored`) sont définis par instance pour compatibilité complète avec le launcher.

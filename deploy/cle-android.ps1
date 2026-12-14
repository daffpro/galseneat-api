# Crée une seule fois la clé qui signe les trois applis Android (Pro, Market, Livreur).
# Elle reste sur cet ordinateur, dans votre dossier .galseneat, et n'entre jamais dans un dépôt.
#   powershell -ExecutionPolicy Bypass -File deploy\cle-android.ps1
$ErrorActionPreference = 'Stop'
$dossier = if ($env:GALSENEAT_CLE) { $env:GALSENEAT_CLE } else { Join-Path $env:USERPROFILE '.galseneat' }
$cle = Join-Path $dossier 'galseneat.jks'
$reglages = Join-Path $dossier 'signature.properties'
if (Test-Path $cle) { Write-Host "La clé existe déjà : $cle. Rien n'a été changé."; exit 0 }

$keytool = @("$env:JAVA_HOME\bin\keytool.exe", "$env:ProgramFiles\Android\Android Studio\jbr\bin\keytool.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $keytool) { throw 'keytool est introuvable : installez Android Studio.' }

function Read-Secret([string]$question) {
  $s = Read-Host $question -AsSecureString
  [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}
Write-Host "Choisissez le mot de passe de la clé (12 caractères au moins, lettres et chiffres). Rien ne s'affiche pendant la saisie."
$mdp = Read-Secret 'Mot de passe'
if ($mdp -notmatch '^[A-Za-z0-9._-]{12,}$') { throw 'Mot de passe refusé : 12 caractères au moins, lettres, chiffres, point ou tiret.' }
if ($mdp -cne (Read-Secret 'Encore une fois')) { throw 'Les deux mots de passe sont différents. Recommencez.' }

New-Item -ItemType Directory -Force $dossier | Out-Null
$env:GALSENEAT_MDP = $mdp
try {
  & $keytool -genkeypair -keystore $cle -alias galseneat -keyalg RSA -keysize 4096 -validity 10950 -storetype PKCS12 -storepass:env GALSENEAT_MDP -dname 'CN=GalsenEAT, O=Jumycom, L=Dakar, C=SN'
  if ($LASTEXITCODE -ne 0) { throw 'La création de la clé a échoué.' }
} finally { Remove-Item Env:GALSENEAT_MDP }
$texte = "fichier=$($cle -replace '\\', '/')`nalias=galseneat`nmotDePasse=$mdp`n"
[IO.File]::WriteAllText($reglages, $texte, (New-Object Text.UTF8Encoding $false))
# Seul votre compte Windows peut lire le dossier.
icacls $dossier /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null

Write-Host ''
Write-Host "Clé créée dans $dossier"
Write-Host 'Copiez ce dossier sur une clé USB ou un coffre en ligne, et notez le mot de passe.'
Write-Host 'Si vous la perdez, les applis déjà installées ne pourront plus être mises à jour.'

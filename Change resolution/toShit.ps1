Import-Module WindowsDisplayManager

$primaryDisplay = GetPrimaryDisplay

$ok1 = $primaryDisplay.SetResolution(3440, 1440, 165)
$ok2 = $primaryDisplay.EnableHdr()

Write-Host "Update Successful?: $($ok1 -and $ok2)"
Import-Module WindowsDisplayManager

$primaryDisplay = GetPrimaryDisplay

$ok1 = $primaryDisplay.SetResolution(2560, 1440, 165)
$ok2 = $primaryDisplay.DisableHdr()

Write-Host "Update Successful?: $($ok1 -and $ok2)"
# PowerScope data collector - outputs one JSON object to stdout.
# All script text is ASCII-only on purpose (Windows console GBK safe).
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

function Get-Num($v, $default = 0) {
    if ($null -eq $v) { return $default }
    $n = 0.0
    if ([double]::TryParse([string]$v, [ref]$n)) { return $n }
    return $default
}

# --- CPU -----------------------------------------------------------------
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$cpuName = [string]$cpu.Name
$cpuCores = Get-Num $cpu.NumberOfCores
$cpuThreads = Get-Num $cpu.NumberOfLogicalProcessors
$cpuMaxMHz = Get-Num $cpu.MaxClockSpeed
$cpuCurMHz = Get-Num $cpu.CurrentClockSpeed
$cpuLoad = Get-Num $cpu.LoadPercentage

# --- Battery / AC --------------------------------------------------------
$bwmi = Get-CimInstance -Namespace root\wmi -ClassName BatteryStatus | Select-Object -First 1
$batt = Get-CimInstance Win32_Battery | Select-Object -First 1
$static = Get-CimInstance -Namespace root\wmi -ClassName BatteryStaticData | Select-Object -First 1
$acOnline = $true
$charging = $false
$discharging = $false
$chargeRateMw = 0.0
$dischargeRateMw = 0.0
$battVoltageMv = 0.0
$remainingMwh = 0.0
$designedMwh = 0.0
if ($bwmi) {
    $acOnline = [bool]$bwmi.PowerOnline
    $charging = [bool]$bwmi.Charging
    $discharging = [bool]$bwmi.Discharging
    $chargeRateMw = Get-Num $bwmi.ChargeRate
    $dischargeRateMw = Get-Num $bwmi.DischargeRate
    $battVoltageMv = Get-Num $bwmi.Voltage
    $remainingMwh = Get-Num $bwmi.RemainingCapacity
}
$pct = Get-Num $batt.EstimatedChargeRemaining
if ($pct -le 0 -and $bwmi) {
    if ($static -and (Get-Num $static.DesignedCapacity) -gt 0) {
        $pct = [math]::Round(100.0 * $remainingMwh / (Get-Num $static.DesignedCapacity))
    }
}
if ($static) {
    $designedMwh = Get-Num $static.DesignedCapacity
    if ($battVoltageMv -le 0) { $battVoltageMv = Get-Num $static.DesignedVoltage }
}
$battPresent = [bool]$batt

# --- Power scheme --------------------------------------------------------
$scheme = powercfg /getactivescheme 2>$null
$schemeGuid = ''
$schemeName = ''
if ($scheme -match '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})') {
    $schemeGuid = $matches[1]
    if ($scheme -match '\((.+?)\)') { $schemeName = $matches[1] }
}

# --- System --------------------------------------------------------------
$cs = Get-CimInstance Win32_ComputerSystem | Select-Object -First 1
$os = Get-CimInstance Win32_OperatingSystem | Select-Object -First 1
$manufacturer = [string]$cs.Manufacturer
$model = [string]$cs.Model
$osName = [string]$os.Caption
$totalRamGb = [math]::Round((Get-Num $os.TotalVisibleMemorySize) / 1048576, 1)

$out = [ordered]@{
    ts            = (Get-Date).ToString('o')
    cpu_name      = $cpuName.Trim()
    cpu_cores     = $cpuCores
    cpu_threads   = $cpuThreads
    cpu_max_mhz   = $cpuMaxMHz
    cpu_cur_mhz   = $cpuCurMHz
    cpu_load      = $cpuLoad
    ac_online     = $acOnline
    charging      = $charging
    discharging   = $discharging
    batt_present  = $battPresent
    batt_pct      = $pct
    charge_rate_mw    = $chargeRateMw
    discharge_rate_mw = $dischargeRateMw
    batt_voltage_mv   = $battVoltageMv
    remaining_mwh     = $remainingMwh
    designed_mwh      = $designedMwh
    scheme_guid   = $schemeGuid
    scheme_name   = $schemeName
    manufacturer  = $manufacturer.Trim()
    model         = $model.Trim()
    os_name       = $osName.Trim()
    ram_gb        = $totalRamGb
}
$out | ConvertTo-Json -Compress

# WattViz data collector - outputs one JSON object to stdout.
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

# --- CPU temperature -----------------------------------------------------
# Windows consumer platforms rarely expose CPU package temperature through
# standard WMI. Try, in order: LibreHardwareMonitor, OpenHardwareMonitor,
# ACPI thermal zone, Win32_TemperatureProbe. Report the source so the UI can
# tell a real sensor reading from "unavailable". Never fabricate a value.
$cpuTempC = 0.0
$cpuTempSource = ''
# 1) LibreHardwareMonitor / OpenHardwareMonitor (needs the tool running).
foreach ($ns in @('root\LibreHardwareMonitor', 'root\OpenHardwareMonitor')) {
    if ($cpuTempC -gt 0) { break }
    $sensors = Get-CimInstance -Namespace $ns -ClassName Sensor -ErrorAction SilentlyContinue
    if ($sensors) {
        $best = $sensors | Where-Object {
            $_.SensorType -eq 'Temperature' -and $_.Name -match 'CPU Package|CPU Core Max|Package T0|Tctl|Tdie' -and (Get-Num $_.Value) -gt 0
        } | Select-Object -First 1
        if (-not $best) {
            $best = $sensors | Where-Object {
                $_.SensorType -eq 'Temperature' -and $_.Name -match 'CPU' -and (Get-Num $_.Value) -gt 0
            } | Sort-Object { Get-Num $_.Value } -Descending | Select-Object -First 1
        }
        if ($best) {
            $cpuTempC = [math]::Round((Get-Num $best.Value), 1)
            $cpuTempSource = if ($ns -match 'Libre') { 'LibreHardwareMonitor' } else { 'OpenHardwareMonitor' }
        }
    }
}
# 2) ACPI thermal zone (gives degrees Kelvin x10). Often absent on laptops.
if ($cpuTempC -le 0) {
    $tz = Get-CimInstance -Namespace root\wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue |
          Sort-Object CurrentTemperature -Descending | Select-Object -First 1
    if ($tz) {
        $tk = Get-Num $tz.CurrentTemperature
        if ($tk -gt 2000) {
            $cpuTempC = [math]::Round(($tk / 10.0) - 273.15, 1)
            $cpuTempSource = 'ACPI thermal zone'
        }
    }
}
# 3) Win32_TemperatureProbe (CurrentReading is an enum index, usually empty).
if ($cpuTempC -le 0) {
    $probe = Get-CimInstance Win32_TemperatureProbe -ErrorAction SilentlyContinue |
             Where-Object { (Get-Num $_.CurrentReading) -gt 0 } | Select-Object -First 1
    if ($probe) {
        # CurrentReading is 0..100 scaled to the probe range; treat as Celsius
        # only when plausible. Most consumer machines leave this empty.
        $pr = Get-Num $probe.CurrentReading
        if ($pr -ge 20 -and $pr -le 110) {
            $cpuTempC = $pr
            $cpuTempSource = 'Win32_TemperatureProbe'
        }
    }
}

# --- CPU package power (firmware sensor via LHM/OHM WMI bridge) ----------
# LibreHardwareMonitor / OpenHardwareMonitor expose CPU package power sensors
# that they read from RAPL/MSR. This is a REAL firmware watt reading. When no
# such tool runs, leave it empty and the collector keeps its CPU model.
$cpuPkgW = 0.0
$cpuPkgSrc = ''
foreach ($ns in @('root\LibreHardwareMonitor', 'root\OpenHardwareMonitor')) {
    if ($cpuPkgW -gt 0) { break }
    $pwSensors = Get-CimInstance -Namespace $ns -ClassName Sensor -ErrorAction SilentlyContinue
    if ($pwSensors) {
        $pwBest = $pwSensors | Where-Object {
            $_.SensorType -eq 'Power' -and $_.Name -match 'CPU Package|CPU Total|Processor Power|Package Power' -and (Get-Num $_.Value) -gt 0
        } | Select-Object -First 1
        if ($pwBest) {
            $cpuPkgW = [math]::Round((Get-Num $pwBest.Value), 1)
            $cpuPkgSrc = if ($ns -match 'Libre') { 'LibreHardwareMonitor/RAPL' } else { 'OpenHardwareMonitor/RAPL' }
        }
    }
}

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

# Quick health/runtime estimate from live fuel-gauge readings.
# This is a rough fallback; the authoritative full-charge capacity comes from
# powercfg /batteryreport (collector.js batteryHealth, cached separately).
$fullChargeMwhEst = 0.0
$healthPctEst = 0.0
$runtimeMin = 0.0
if ($pct -gt 0 -and $remainingMwh -gt 0) {
    $fullChargeMwhEst = [math]::Round($remainingMwh * 100.0 / $pct)
}
if ($designedMwh -gt 0 -and $fullChargeMwhEst -gt 0) {
    $healthPctEst = [math]::Round(100.0 * $fullChargeMwhEst / $designedMwh, 1)
}
if ($dischargeRateMw -gt 0 -and $remainingMwh -gt 0) {
    $runtimeMin = [math]::Round(60.0 * $remainingMwh / $dischargeRateMw, 1)
}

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
    cpu_temp_c    = $cpuTempC
    cpu_temp_src  = $cpuTempSource
    cpu_pkg_w     = $cpuPkgW
    cpu_pkg_src   = $cpuPkgSrc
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
    full_mwh_est      = $fullChargeMwhEst
    health_pct_est    = $healthPctEst
    runtime_min       = $runtimeMin
    scheme_guid   = $schemeGuid
    scheme_name   = $schemeName
    manufacturer  = $manufacturer.Trim()
    model         = $model.Trim()
    os_name       = $osName.Trim()
    ram_gb        = $totalRamGb
}
$out | ConvertTo-Json -Compress

use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GpuBackend {
    Cuda,
    Vulkan,
    Metal,
    Cpu,
}

impl GpuBackend {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Cuda => "cuda",
            Self::Vulkan => "vulkan",
            Self::Metal => "metal",
            Self::Cpu => "cpu",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub vendor: String,
    #[serde(rename = "vramTotalMiB")]
    pub vram_total_mib: u64,
    #[serde(rename = "vramFreeMiB")]
    pub vram_free_mib: Option<u64>,
    pub backend: GpuBackend,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HardwareProfile {
    pub cpu_model: String,
    pub physical_cores: usize,
    #[serde(rename = "totalRamMiB")]
    pub total_ram_mib: u64,
    #[serde(rename = "availableRamMiB")]
    pub available_ram_mib: u64,
    pub gpus: Vec<GpuInfo>,
    pub recommended_backend: GpuBackend,
    pub recommended_tier_id: String,
    pub recommended_model_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TierRecommendation {
    pub backend: GpuBackend,
    pub tier_id: &'static str,
    pub model_id: &'static str,
}

/// Pure, deterministic hardware -> backend + sovereign `eriktonon/*` tier policy (AD-4 / STORY-03 AC-2).
pub fn recommend_tier(profile: &HardwareProfile) -> TierRecommendation {
    let best_gpu = select_best_gpu(&profile.gpus);
    let backend = best_gpu.map(|g| g.backend).unwrap_or(GpuBackend::Cpu);
    let vram_total_mib = best_gpu.map(|g| g.vram_total_mib).unwrap_or(0);
    let vram_free_mib = best_gpu
        .and_then(|g| g.vram_free_mib)
        .unwrap_or(vram_total_mib);
    let ram_mib = profile.total_ram_mib;

    let (tier_id, model_id) = if backend != GpuBackend::Cpu
        && vram_total_mib >= 24_000
        && vram_free_mib >= 18_500
        && ram_mib >= 20_480
    {
        (
            "deep_research_max",
            "eriktonon/granite4.2-uncensored:30b-q3",
        )
    } else if backend != GpuBackend::Cpu
        && vram_total_mib >= 15_360
        && vram_free_mib >= 12_500
        && ram_mib >= 14_336
    {
        ("deep_research", "eriktonon/bonsai-2-uncensored:27b")
    } else if backend != GpuBackend::Cpu && vram_total_mib >= 7_680 && ram_mib >= 10_240 {
        (
            "standard_search",
            "eriktonon/deepseek-v4.1-flash-1017:9b",
        )
    } else if backend != GpuBackend::Cpu && vram_total_mib >= 5_600 && ram_mib >= 7_680 {
        ("balanced", "eriktonon/bonsai-2-uncensored:9b")
    } else if (backend != GpuBackend::Cpu && vram_total_mib >= 3_800)
        || (backend == GpuBackend::Cpu && ram_mib >= 10_240)
    {
        ("light", "eriktonon/bonsai-2-uncensored:4b")
    } else {
        ("eco", "eriktonon/bonsai-2-uncensored:2b")
    };

    TierRecommendation {
        backend,
        tier_id,
        model_id,
    }
}

fn backend_priority(b: GpuBackend) -> u8 {
    match b {
        GpuBackend::Cuda => 3,
        GpuBackend::Metal => 2,
        GpuBackend::Vulkan => 1,
        GpuBackend::Cpu => 0,
    }
}

fn select_best_gpu(gpus: &[GpuInfo]) -> Option<&GpuInfo> {
    gpus.iter()
        .filter(|g| g.backend != GpuBackend::Cpu)
        .max_by_key(|g| (backend_priority(g.backend), g.vram_total_mib))
}

/// Probes host CPU, physical cores, total/available RAM, and GPUs (CUDA/Vulkan/Metal/CPU fallback).
pub fn probe_hardware() -> HardwareProfile {
    let mut sys = System::new_with_specifics(
        RefreshKind::nothing()
            .with_cpu(CpuRefreshKind::nothing().with_cpu_usage())
            .with_memory(MemoryRefreshKind::everything()),
    );
    sys.refresh_memory();
    sys.refresh_cpu_all();

    let cpu_model = sys
        .cpus()
        .first()
        .map(|c| c.brand().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown CPU".to_string());

    let physical_cores = sys
        .physical_core_count()
        .unwrap_or_else(|| sys.cpus().len().max(1));

    let total_ram_mib = sys.total_memory() / (1024 * 1024);
    let available_ram_mib = sys.available_memory() / (1024 * 1024);

    let mut gpus = Vec::new();
    gpus.extend(probe_cuda_gpus());

    #[cfg(target_os = "macos")]
    if gpus.is_empty() {
        gpus.extend(probe_metal_gpus(total_ram_mib));
    }

    if gpus.is_empty() {
        gpus.extend(probe_vulkan_gpus());
    }

    let mut profile = HardwareProfile {
        cpu_model,
        physical_cores,
        total_ram_mib,
        available_ram_mib,
        gpus,
        recommended_backend: GpuBackend::Cpu,
        recommended_tier_id: "eco".to_string(),
        recommended_model_id: "eriktonon/bonsai-2-uncensored:2b".to_string(),
    };

    let rec = recommend_tier(&profile);
    profile.recommended_backend = rec.backend;
    profile.recommended_tier_id = rec.tier_id.to_string();
    profile.recommended_model_id = rec.model_id.to_string();
    profile
}

/// Parses `nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader,nounits`.
pub fn parse_nvidia_smi_csv(stdout: &str) -> Vec<GpuInfo> {
    let mut gpus = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.split(',').map(str::trim).collect();
        if parts.len() < 2 {
            continue;
        }
        let name = parts[0].to_string();
        let total_mib = parts[1].parse::<u64>().unwrap_or(0);
        let free_mib = parts.get(2).and_then(|s| s.parse::<u64>().ok());
        if !name.is_empty() && total_mib > 0 {
            gpus.push(GpuInfo {
                name,
                vendor: "NVIDIA".to_string(),
                vram_total_mib: total_mib,
                vram_free_mib: free_mib,
                backend: GpuBackend::Cuda,
            });
        }
    }
    gpus
}

fn find_immutable_probe_tool(candidates: &[&'static str]) -> Option<&'static str> {
    for &p in candidates {
        let path = Path::new(p);
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if meta.is_file() && !meta.file_type().is_symlink() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if meta.uid() == 0 && (meta.mode() & 0o022) == 0 && (meta.mode() & 0o111) != 0 {
                        return Some(p);
                    }
                }
                #[cfg(not(unix))]
                {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn probe_cuda_gpus() -> Vec<GpuInfo> {
    #[cfg(unix)]
    let tool = find_immutable_probe_tool(&[
        "/usr/bin/nvidia-smi",
        "/usr/local/bin/nvidia-smi",
        "/opt/cuda/bin/nvidia-smi",
    ]);
    #[cfg(windows)]
    let tool = Some("nvidia-smi.exe");

    let Some(bin) = tool else {
        return Vec::new();
    };

    let output = Command::new(bin)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args([
            "--query-gpu=name,memory.total,memory.free",
            "--format=csv,noheader,nounits",
        ])
        .output();

    match output {
        Ok(out) if out.status.success() => {
            parse_nvidia_smi_csv(&String::from_utf8_lossy(&out.stdout))
        }
        _ => Vec::new(),
    }
}

/// Parses `vulkaninfo --summary` output for GPU names and vendor inference.
pub fn parse_vulkaninfo_summary(stdout: &str) -> Vec<GpuInfo> {
    let mut gpus = Vec::new();
    let mut current_name: Option<String> = None;
    let mut current_type: Option<String> = None;

    let flush = |name: &mut Option<String>,
                 dev_type: &mut Option<String>,
                 out: &mut Vec<GpuInfo>| {
        if let Some(gpu_name) = name.take() {
            let dtype = dev_type.take().unwrap_or_default();
            if dtype.contains("CPU") || gpu_name.to_ascii_lowercase().contains("llvmpipe") {
                return;
            }
            let lower = gpu_name.to_ascii_lowercase();
            let vendor = if lower.contains("amd") || lower.contains("radeon") {
                "AMD"
            } else if lower.contains("nvidia") || lower.contains("geforce") || lower.contains("rtx") {
                "NVIDIA"
            } else if lower.contains("intel") {
                "Intel"
            } else {
                "Vulkan"
            };
            // Conservative estimate when summary omits heap sizes: 4096 MiB discrete, 2048 MiB integrated
            let est_vram = if dtype.contains("DISCRETE") { 4096 } else { 2048 };
            out.push(GpuInfo {
                name: gpu_name,
                vendor: vendor.to_string(),
                vram_total_mib: est_vram,
                vram_free_mib: None,
                backend: GpuBackend::Vulkan,
            });
        }
    };

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("GPU") && trimmed.ends_with(':') {
            flush(&mut current_name, &mut current_type, &mut gpus);
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("deviceName") {
            if current_name.is_some() {
                flush(&mut current_name, &mut current_type, &mut gpus);
            }
            if let Some(val) = rest.split('=').nth(1) {
                current_name = Some(val.trim().to_string());
            }
        } else if let Some(rest) = trimmed.strip_prefix("deviceType") {
            if current_type.is_some() && current_name.is_some() {
                flush(&mut current_name, &mut current_type, &mut gpus);
            }
            if let Some(val) = rest.split('=').nth(1) {
                current_type = Some(val.trim().to_string());
            }
        }
    }
    flush(&mut current_name, &mut current_type, &mut gpus);
    gpus
}

fn probe_vulkan_gpus() -> Vec<GpuInfo> {
    #[cfg(unix)]
    let tool = find_immutable_probe_tool(&["/usr/bin/vulkaninfo", "/usr/local/bin/vulkaninfo"]);
    #[cfg(windows)]
    let tool = Some("vulkaninfo.exe");

    let Some(bin) = tool else {
        return Vec::new();
    };

    let output = Command::new(bin)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .arg("--summary")
        .output();

    match output {
        Ok(out) if out.status.success() => {
            parse_vulkaninfo_summary(&String::from_utf8_lossy(&out.stdout))
        }
        _ => Vec::new(),
    }
}

#[cfg(target_os = "macos")]
fn probe_metal_gpus(total_ram_mib: u64) -> Vec<GpuInfo> {
    // Apple Silicon unified memory budget (~70% usable by Metal without heavy swap pressure)
    let metal_budget = (total_ram_mib * 70) / 100;
    if metal_budget >= 4096 {
        vec![GpuInfo {
            name: "Apple Silicon Metal GPU".to_string(),
            vendor: "Apple".to_string(),
            vram_total_mib: metal_budget,
            vram_free_mib: None,
            backend: GpuBackend::Metal,
        }]
    } else {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_profile(ram_mib: u64, gpus: Vec<GpuInfo>) -> HardwareProfile {
        HardwareProfile {
            cpu_model: "Test CPU".into(),
            physical_cores: 8,
            total_ram_mib: ram_mib,
            available_ram_mib: ram_mib / 2,
            gpus,
            recommended_backend: GpuBackend::Cpu,
            recommended_tier_id: String::new(),
            recommended_model_id: String::new(),
        }
    }

    fn mk_gpu(vram_mib: u64, backend: GpuBackend) -> GpuInfo {
        GpuInfo {
            name: "Test GPU".into(),
            vendor: "Test".into(),
            vram_total_mib: vram_mib,
            vram_free_mib: Some(vram_mib),
            backend,
        }
    }

    #[test]
    fn recommend_tier_maps_all_hardware_profiles_deterministically() {
        // 1. Eco: CPU-only 6 GB RAM
        let eco = recommend_tier(&mk_profile(6144, vec![]));
        assert_eq!(eco.backend, GpuBackend::Cpu);
        assert_eq!(eco.tier_id, "eco");
        assert_eq!(eco.model_id, "eriktonon/bonsai-2-uncensored:2b");

        // 2. Light: 4 GB VRAM laptop OR 16 GB RAM CPU-only
        let light_gpu = recommend_tier(&mk_profile(8192, vec![mk_gpu(4096, GpuBackend::Cuda)]));
        assert_eq!(light_gpu.backend, GpuBackend::Cuda);
        assert_eq!(light_gpu.tier_id, "light");
        assert_eq!(light_gpu.model_id, "eriktonon/bonsai-2-uncensored:4b");

        let light_cpu = recommend_tier(&mk_profile(16384, vec![]));
        assert_eq!(light_cpu.backend, GpuBackend::Cpu);
        assert_eq!(light_cpu.tier_id, "light");

        // 3. Balanced: 6 GB VRAM
        let balanced = recommend_tier(&mk_profile(16384, vec![mk_gpu(6144, GpuBackend::Vulkan)]));
        assert_eq!(balanced.backend, GpuBackend::Vulkan);
        assert_eq!(balanced.tier_id, "balanced");
        assert_eq!(balanced.model_id, "eriktonon/bonsai-2-uncensored:9b");

        // 4. Standard Search (Flagship): 8–12 GB VRAM
        let standard = recommend_tier(&mk_profile(16384, vec![mk_gpu(8192, GpuBackend::Cuda)]));
        assert_eq!(standard.backend, GpuBackend::Cuda);
        assert_eq!(standard.tier_id, "standard_search");
        assert_eq!(
            standard.model_id,
            "eriktonon/deepseek-v4.1-flash-1017:9b"
        );

        // 5. Deep Research: 16 GB VRAM (e.g. RTX 5080 16GB)
        let deep = recommend_tier(&mk_profile(32768, vec![mk_gpu(16303, GpuBackend::Cuda)]));
        assert_eq!(deep.backend, GpuBackend::Cuda);
        assert_eq!(deep.tier_id, "deep_research");
        assert_eq!(deep.model_id, "eriktonon/bonsai-2-uncensored:27b");

        // 5b. 16 GB GPU sharing desktop VRAM (~10 GiB free) prefers fast flagship 9B search
        let mut busy_rtx = mk_gpu(16303, GpuBackend::Cuda);
        busy_rtx.vram_free_mib = Some(10_240);
        let shared_16g = recommend_tier(&mk_profile(32768, vec![busy_rtx]));
        assert_eq!(shared_16g.backend, GpuBackend::Cuda);
        assert_eq!(shared_16g.tier_id, "standard_search");
        assert_eq!(
            shared_16g.model_id,
            "eriktonon/deepseek-v4.1-flash-1017:9b"
        );

        // 6. Deep Research Max: 24 GB+ VRAM (e.g. RTX 3090 / 4090 / Apple M3 Max 64GB)
        let max = recommend_tier(&mk_profile(65536, vec![mk_gpu(24576, GpuBackend::Cuda)]));
        assert_eq!(max.backend, GpuBackend::Cuda);
        assert_eq!(max.tier_id, "deep_research_max");
        assert_eq!(max.model_id, "eriktonon/granite4.2-uncensored:30b-q3");
    }

    #[test]
    fn parses_nvidia_smi_and_vulkaninfo_cleanly() {
        let smi = "NVIDIA GeForce RTX 5080, 16303, 15400\n";
        let gpus = parse_nvidia_smi_csv(smi);
        assert_eq!(gpus.len(), 1);
        assert_eq!(gpus[0].name, "NVIDIA GeForce RTX 5080");
        assert_eq!(gpus[0].vram_total_mib, 16303);
        assert_eq!(gpus[0].vram_free_mib, Some(15400));
        assert_eq!(gpus[0].backend, GpuBackend::Cuda);

        let vk = r#"
GPU0:
    deviceType = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU
    deviceName = AMD Radeon RX 7800 XT
GPU1:
    deviceType = PHYSICAL_DEVICE_TYPE_CPU
    deviceName = llvmpipe (LLVM 18.1.8, 256 bits)
"#;
        let vk_gpus = parse_vulkaninfo_summary(vk);
        assert_eq!(vk_gpus.len(), 1);
        assert_eq!(vk_gpus[0].vendor, "AMD");
        assert_eq!(vk_gpus[0].backend, GpuBackend::Vulkan);
    }
}

import { HOUR } from './planner.mjs';

export const locations = {
  '臺北市': [25.0375, 121.5637], '新北市': [25.012, 121.4657],
  '基隆市': [25.1317, 121.7446], '桃園市': [24.9936, 121.301],
  '新竹市': [24.8045, 120.9686], '新竹縣': [24.8269, 121.012],
  '苗栗縣': [24.5602, 120.8214], '臺中市': [24.161, 120.6466],
  '彰化縣': [24.0755, 120.544], '南投縣': [23.9607, 120.9719],
  '雲林縣': [23.7092, 120.4313], '嘉義市': [23.48, 120.4491],
  '嘉義縣': [23.459, 120.2932], '臺南市': [22.9929, 120.1851],
  '高雄市': [22.6209, 120.312], '屏東縣': [22.6761, 120.4942],
  '宜蘭縣': [24.7314, 121.763], '花蓮縣': [23.9911, 121.6112],
  '臺東縣': [22.7554, 121.1501], '澎湖縣': [23.5706, 119.5793],
  '金門縣': [24.432, 118.3186], '連江縣': [26.1605, 119.9519],
};

export async function loadWeather(location, signal) {
  const [latitude, longitude] = locations[location];
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude, longitude,
    hourly: 'temperature_2m,relative_humidity_2m,wind_speed_10m,precipitation_probability',
    timezone: 'Asia/Taipei',
    forecast_hours: '74',
    timeformat: 'unixtime',
  });
  const response = await fetch(url, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('無法取得預報');
  const { hourly } = await response.json();
  if (!Array.isArray(hourly?.time) || !hourly.time.length) throw new Error('預報資料不完整');
  return new Map(hourly.time.map((time, index) => [time * 1000, {
    temperature: hourly.temperature_2m?.[index],
    humidity: hourly.relative_humidity_2m?.[index],
    wind: hourly.wind_speed_10m?.[index],
    rain: hourly.precipitation_probability?.[index],
  }]));
}

export function demoWeather(now) {
  const start = Math.floor(now / HOUR) * HOUR;
  return new Map(Array.from({ length: 74 }, (_, index) => {
    const time = start + index * HOUR;
    const hour = new Date(time + 8 * HOUR).getUTCHours();
    return [time, {
      temperature: hour < 8 ? 24 : 28,
      humidity: hour < 8 ? 67 : 58,
      wind: 12,
      rain: hour >= 16 && hour < 19 && index < 24 ? 40 : 10,
    }];
  }));
}

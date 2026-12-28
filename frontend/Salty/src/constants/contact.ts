export const SUPPORT_CONTACT = {
  phone: '+94 71 829 5010',
  telUrl: 'tel:+94718295010',
  whatsappNumber: '94718295010',
  whatsappUrl: 'https://wa.me/94718295010',
  email: 'finalshotw@gmail.com',
  emailUrl: 'mailto:finalshotw@gmail.com',
  hours: 'Mon - Sat: 8:30 AM - 6:30 PM',
} as const

export const PLAN_CATALOG = {
  mini: {
    name: 'Mini Scale',
    fullName: 'Mini Scale Shop',
    price: 'LKR 3,500',
    period: '/month',
    workersLimit: '5 Workers',
    categoryLimit: '1,000 Items per category',
  },
  medium: {
    name: 'Medium Scale',
    fullName: 'Medium Scale Shop',
    price: 'LKR 9,900',
    period: '/month',
    workersLimit: '10 Workers',
    categoryLimit: '5,000 Items per category',
  },
  large: {
    name: 'Large Scale',
    fullName: 'Large Scale Shop',
    price: 'Contact Us',
    period: '',
    workersLimit: 'Unlimited Workers',
    categoryLimit: 'Unlimited Items per category',
  },
} as const
